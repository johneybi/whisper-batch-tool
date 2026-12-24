use crate::{
    config::Config,
    nano::Segment,
    native::{atomic_write, checked_output, ffmpeg},
    whisper::{self, WhisperOptions},
};
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, BufRead},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

fn emit(kind: &str, payload: Value) {
    println!("{}", json!({"type":kind,"payload":payload}));
}

fn stamp(time: f64, separator: char) -> String {
    let millis = (time.max(0.0) * 1000.0).round() as u64;
    format!(
        "{:02}:{:02}:{:02}{separator}{:03}",
        millis / 3_600_000,
        millis / 60_000 % 60,
        millis / 1000 % 60,
        millis % 1000
    )
}

fn formats(
    source: &Path,
    result: &whisper::WhisperResult,
    model: &str,
    elapsed: f64,
    options: &Value,
) -> Result<Vec<String>> {
    let output_dir = options["output_dir"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| source.parent().unwrap_or(Path::new(".")).to_path_buf());
    fs::create_dir_all(&output_dir)?;
    let stem = source
        .file_stem()
        .context("Invalid file name")?
        .to_string_lossy();
    let text = result
        .segments
        .iter()
        .map(|s| s.text.as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let overwrite = options["overwrite"].as_bool().unwrap_or(false);
    let requested = options["output_formats"]
        .as_array()
        .cloned()
        .unwrap_or_else(|| vec![json!("txt"), json!("srt")]);
    let mut outputs = Vec::new();
    for format in requested
        .into_iter()
        .filter_map(|s| s.as_str().map(str::to_owned))
    {
        let mut path = output_dir.join(format!("{stem}.{format}"));
        if !overwrite {
            let mut n = 1;
            while path.exists() {
                path = output_dir.join(format!("{stem}_{n}.{format}"));
                n += 1;
            }
        }
        let body = match format.as_str() {
            "txt" => {
                let mut body = format!("# Whisper transcription result\n# Source file: {}\n# Model: {model}\n# Created: {}\n# Elapsed seconds: {elapsed:.1}\n#{}\n\n## Full text\n\n{text}\n\n## Segments\n\n", source.display(), chrono::Local::now().format("%Y-%m-%d %H:%M:%S"), "=".repeat(60));
                for segment in &result.segments {
                    body.push_str(&format!(
                        "[{}-{}] {}\n",
                        &stamp(segment.start, '.')[..8],
                        &stamp(segment.end, '.')[..8],
                        segment.text
                    ));
                }
                body
            }
            "srt" | "vtt" => {
                let mut body = if format == "vtt" {
                    "WEBVTT\n\n".into()
                } else {
                    String::new()
                };
                let separator = if format == "vtt" { '.' } else { ',' };
                for (i, segment) in result.segments.iter().enumerate() {
                    if format == "srt" {
                        body.push_str(&format!("{}\n", i + 1));
                    }
                    body.push_str(&format!(
                        "{} --> {}\n{}\n\n",
                        stamp(segment.start, separator),
                        stamp(segment.end, separator),
                        segment.text
                    ));
                }
                body
            }
            "json" => serde_json::to_string_pretty(
                &json!({"source":source,"model":model,"elapsed_seconds":elapsed,"text":text,"segments":result.segments,"language":result.language}),
            )?,
            "tsv" => {
                let mut body = "start\tend\ttext\n".to_owned();
                for Segment { start, end, text } in &result.segments {
                    body.push_str(&format!(
                        "{start:.3}\t{end:.3}\t{}\n",
                        text.replace('\t', " ")
                    ));
                }
                body
            }
            _ => bail!("Unsupported output format: {format}"),
        };
        atomic_write(&path, body)?;
        outputs.push(path.to_string_lossy().into_owned());
    }
    Ok(outputs)
}

pub fn run(config: &Config, mode: &str) -> Result<()> {
    if mode == "self-test" {
        let ok = checked_output(
            ffmpeg().arg("-version"),
            &AtomicBool::new(false),
            Duration::from_secs(5),
        )
        .is_ok();
        emit(
            "done",
            json!({"ok":ok,"detail":if ok {"FFmpeg ready"} else {"FFmpeg not found"}}),
        );
        return Ok(());
    }
    if mode == "runtime-info" {
        emit("done", whisper::runtime_info(config));
        return Ok(());
    }
    if mode != "transcribe" {
        bail!("Unsupported worker command: {mode}");
    }
    let mut line = String::new();
    let mut stdin = io::stdin().lock();
    stdin.read_line(&mut line)?;
    let payload: Value = serde_json::from_str(&line)?;
    drop(stdin);
    let files = payload["files"]
        .as_array()
        .context("Files must be an array")?;
    let options = &payload["options"];
    let model = options["model_name"].as_str().unwrap_or("small");
    let language = options["language"].as_str().unwrap_or("ko");
    let task = options["task"].as_str().unwrap_or("transcribe");
    let device = options["device"].as_str().unwrap_or("auto");
    if !whisper::MODELS.contains(&model) || !["transcribe", "translate"].contains(&task) {
        bail!("Invalid transcription options");
    }
    let stop = Arc::new(AtomicBool::new(false));
    let cancel = stop.clone();
    thread::spawn(move || {
        let mut line = String::new();
        if io::stdin().read_line(&mut line).is_ok() && line.trim() == "cancel" {
            cancel.store(true, Ordering::Release);
        }
    });
    let mut outputs = Vec::new();
    let mut success = Vec::new();
    let mut failures = Vec::new();
    let scratch = config.data.join("native-tmp");
    fs::create_dir_all(&scratch)?;
    for (index, value) in files.iter().enumerate() {
        if stop.load(Ordering::Acquire) {
            break;
        }
        let path = value.as_str().context("Invalid file path")?.to_owned();
        let source = Path::new(&path);
        emit(
            "file-state",
            json!({"index":index,"path":path,"state":"running"}),
        );
        emit(
            "status",
            json!({"index":index+1,"total":files.len(),"file":source.file_name().unwrap_or_default().to_string_lossy(),"path":path}),
        );
        let wav = scratch.join(format!("{}.wav", uuid::Uuid::new_v4()));
        let start = Instant::now();
        let result = (|| -> Result<(Vec<String>, String)> {
            whisper::convert_audio(source, &wav, &stop)?;
            let progress_path = path.clone();
            let total = files.len();
            let progress = Box::new(move |line: &str| {
                if let Some(percent) = whisper::progress_percent(line) {
                    emit(
                        "frame-progress",
                        json!({"index":index,"path":progress_path,"current":percent,"total":100,"batchTotal":total}),
                    );
                }
            });
            let result = whisper::transcribe(
                config,
                &wav,
                WhisperOptions {
                    model,
                    language,
                    device,
                    translate: task == "translate",
                    previous_text: options["condition_on_previous_text"]
                        .as_bool()
                        .unwrap_or(false),
                    prompt: None,
                },
                &stop,
                Some(progress),
            )?;
            let created = formats(
                source,
                &result,
                model,
                start.elapsed().as_secs_f64(),
                options,
            )?;
            if let Err(error) = crate::personalization::record_file(&config.data, source, &created)
            {
                eprintln!("Could not index completed transcription: {error}");
            }
            let text = result
                .segments
                .iter()
                .map(|s| s.text.as_str())
                .collect::<Vec<_>>()
                .join(" ");
            Ok((created, text.chars().take(8000).collect()))
        })();
        let _ = fs::remove_file(wav);
        match result {
            Ok((created, preview)) => {
                success.push(path.clone());
                outputs.extend(created.clone());
                emit(
                    "file-state",
                    json!({"index":index,"path":path,"state":"done","outputFiles":created,"previewText":preview,"elapsedSeconds":start.elapsed().as_secs_f64()}),
                );
            }
            Err(_) if stop.load(Ordering::Acquire) => {
                emit(
                    "file-state",
                    json!({"index":index,"path":path,"state":"canceled"}),
                );
                break;
            }
            Err(error) => {
                let message = error.to_string();
                failures.push(json!({"path":path,"error":message}));
                emit(
                    "file-state",
                    json!({"index":index,"path":path,"state":"failed","error":message}),
                );
            }
        }
        emit("progress", json!({"value":index+1,"total":files.len()}));
    }
    let canceled = stop.load(Ordering::Acquire) && success.len() + failures.len() < files.len();
    emit(
        "done",
        json!({"canceled":canceled,"output_files":outputs,"successful_files":success,"failed_files":failures,
        "summary":{"total":files.len(),"succeeded":success.len(),"failed":failures.len()}}),
    );
    Ok(())
}
