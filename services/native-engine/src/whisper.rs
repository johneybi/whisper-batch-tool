use crate::{
    config::Config,
    nano::Segment,
    native::{checked_output, command, ffmpeg, output, output_with_progress},
};
use anyhow::{bail, Context, Result};
use regex::Regex;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
    time::Duration,
};

pub const MODELS: &[&str] = &[
    "tiny",
    "base",
    "small",
    "medium",
    "large",
    "large-v2",
    "large-v3",
    "large-v3-turbo",
];

pub fn runtime_info(config: &Config) -> Value {
    let installed = config.whisper_cli().is_some();
    let mut name = String::new();
    if installed {
        if let Ok(out) = output(
            &mut command("nvidia-smi").args(["--query-gpu=name", "--format=csv,noheader"]),
            &AtomicBool::new(false),
            Duration::from_secs(5),
        ) {
            if out.status.success() {
                name = String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .next()
                    .unwrap_or("")
                    .trim()
                    .into();
            }
        }
    }
    json!({"installed":installed,"version":"whisper.cpp 1.9.1","cudaAvailable":!name.is_empty(),
        "cudaVersion": if name.is_empty() {""} else {"12.4"}, "cudaDeviceName":name,"mpsAvailable":false,
        "label":if !installed {"Whisper native runtime missing".into()} else if name.is_empty() {"Whisper CPU".into()} else {format!("CUDA ready: {name}")},
        "error": if installed {""} else {"Install native Whisper runtime"}})
}

pub fn ensure_model(config: &Config, model: &str, stop: &AtomicBool) -> Result<PathBuf> {
    if !MODELS.contains(&model) {
        bail!("Unsupported Whisper model: {model}");
    }
    let canonical = if model == "large" { "large-v3" } else { model };
    let directory = config.models.join("whisper-ggml");
    fs::create_dir_all(&directory)?;
    let path = directory.join(format!("ggml-{canonical}.bin"));
    if !path.is_file() {
        let temp = directory.join(format!("{canonical}-{}.download", uuid::Uuid::new_v4()));
        let link = format!(
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-{canonical}.bin"
        );
        let downloaded = checked_output(
            command("curl.exe")
                .args([
                    "--fail",
                    "--location",
                    "--silent",
                    "--show-error",
                    "--retry",
                    "2",
                    "-o",
                ])
                .arg(&temp)
                .arg(link),
            stop,
            Duration::from_secs(1800),
        );
        if let Err(error) = downloaded {
            let _ = fs::remove_file(&temp);
            return Err(error);
        }
        fs::rename(temp, &path)?;
    }
    Ok(path)
}

pub struct WhisperOptions<'a> {
    pub model: &'a str,
    pub language: &'a str,
    pub device: &'a str,
    pub translate: bool,
    pub previous_text: bool,
    pub prompt: Option<&'a str>,
}

pub struct WhisperResult {
    pub segments: Vec<Segment>,
    pub language: String,
}

pub fn transcribe(
    config: &Config,
    audio: &Path,
    options: WhisperOptions<'_>,
    stop: &AtomicBool,
    progress: Option<Box<dyn FnMut(&str) + Send>>,
) -> Result<WhisperResult> {
    let exe = config
        .whisper_cli()
        .context("Whisper 네이티브 실행 파일이 없습니다.")?;
    let model = ensure_model(config, options.model, stop)?;
    if !["auto", "cpu", "cuda"].contains(&options.device) {
        bail!(
            "Native Whisper device {} is unavailable on Windows",
            options.device
        );
    }
    if options.device == "cuda" && runtime_info(config)["cudaAvailable"] != true {
        bail!("Whisper CUDA GPU를 사용할 수 없습니다.");
    }
    let scratch = config.data.join("native-tmp");
    fs::create_dir_all(&scratch)?;
    let out = scratch.join(uuid::Uuid::new_v4().to_string());
    let json_file = out.with_extension("json");
    let lang = if options.language.is_empty() {
        "auto"
    } else {
        options.language
    };
    let mut cli = command(exe);
    cli.arg("--model")
        .arg(model)
        .arg("--file")
        .arg(audio)
        .arg("--language")
        .arg(lang)
        .args(["--output-json", "--print-progress", "--output-file"])
        .arg(&out);
    if options.translate {
        cli.arg("--translate");
    }
    if options.device == "cpu" {
        cli.arg("--no-gpu");
    }
    if !options.previous_text {
        cli.args(["--max-context", "0"]);
    }
    if let Some(prompt) = options.prompt {
        cli.arg("--prompt").arg(prompt);
    }
    let result = (|| -> Result<WhisperResult> {
        let output = output_with_progress(&mut cli, stop, Duration::from_secs(36000), progress)?;
        if !output.status.success() {
            bail!(
                "Whisper failed: {}",
                String::from_utf8_lossy(&output.stderr)
                    .chars()
                    .rev()
                    .take(1500)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<String>()
            );
        }
        let raw: Value = serde_json::from_slice(&fs::read(&json_file)?)?;
        let segments = raw["transcription"]
            .as_array()
            .context("Missing Whisper segments")?
            .iter()
            .filter_map(|item| {
                let text = item["text"].as_str()?.trim().to_owned();
                if text.is_empty() {
                    return None;
                }
                Some(Segment {
                    start: item["offsets"]["from"].as_f64()? / 1000.0,
                    end: item["offsets"]["to"].as_f64()? / 1000.0,
                    text,
                })
            })
            .collect();
        Ok(WhisperResult {
            segments,
            language: raw["result"]["language"].as_str().unwrap_or(lang).into(),
        })
    })();
    let _ = fs::remove_file(&json_file);
    result
}

pub fn convert_audio(source: &Path, target: &Path, stop: &AtomicBool) -> Result<()> {
    checked_output(
        ffmpeg()
            .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i"])
            .arg(source)
            .args(["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le"])
            .arg(target),
        stop,
        Duration::from_secs(36000),
    )?;
    Ok(())
}

pub fn progress_percent(line: &str) -> Option<u64> {
    let re = Regex::new(r"progress\s*=\s*(\d+)\s*%").ok()?;
    re.captures(line)?
        .get(1)?
        .as_str()
        .parse::<u64>()
        .ok()
        .map(|n| n.min(100))
}
