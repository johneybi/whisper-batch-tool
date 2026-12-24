use crate::{
    native::{self, checked_output, command, ffmpeg, ManagedChild},
    session::{youtube_id, Coordinator, Run, Timeline},
    store,
};
use anyhow::{anyhow, bail, Context, Result};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};

const POLL: Duration = Duration::from_millis(80);
fn tail(path: &Path) -> String {
    fs::read(path)
        .map(|data| {
            String::from_utf8_lossy(&data[data.len().saturating_sub(4000)..])
                .trim()
                .to_owned()
        })
        .unwrap_or_default()
}

fn child_error(log: &Path, fallback: &str) -> anyhow::Error {
    let message = tail(log);
    anyhow!(
        "{}",
        if message.is_empty() {
            fallback.to_owned()
        } else {
            message
        }
    )
}

fn recording_artifacts(
    coordinator: &Coordinator,
    run: &Run,
    directory: &Path,
    start: f64,
    video_offset: Option<f64>,
) -> Result<()> {
    let audio = directory.join("recording.wav");
    let video = directory.join("window-video.mkv");
    let mut artifacts = json!({});
    if audio.metadata().is_ok_and(|m| m.len() > 44) {
        artifacts["audio_path"] = json!(audio);
    }
    if video.metadata().is_ok_and(|m| m.len() > 0) {
        artifacts["video_path"] = json!(video);
        if audio.exists() && video_offset.is_some() {
            let combined = directory.join("recording.mkv");
            let delta = format!("{:.3}", video_offset.unwrap());
            let result = checked_output(
                ffmpeg()
                    .args([
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-nostdin",
                        "-n",
                        "-itsoffset",
                        &delta,
                        "-i",
                    ])
                    .arg(&video)
                    .arg("-i")
                    .arg(&audio)
                    .args(["-map", "0:v:0", "-map", "1:a:0", "-c", "copy"])
                    .arg(&combined),
                &AtomicBool::new(false),
                Duration::from_secs(120),
            );
            if result.is_ok() {
                artifacts["video_path"] = json!(combined);
                let _ = fs::remove_file(video);
            } else {
                artifacts["recording_warning"] =
                    json!("영상·오디오 합치기 실패 · 각 원본 파일을 보존했습니다.");
            }
        }
    }
    if start > 0.0 {
        native::atomic_write(
            &directory.join("recording.json"),
            serde_json::to_vec_pretty(
                &json!({"capture_started_at":start,"video_start_offset_seconds":video_offset}),
            )?,
        )?;
    }
    if artifacts.as_object().is_some_and(|a| !a.is_empty()) {
        run.update(artifacts)?;
    }
    let _ = coordinator;
    Ok(())
}

pub fn app(coordinator: &Coordinator, run: &Run) -> Result<()> {
    let source = run.source.as_ref().context("App input missing")?;
    let source = native::resolve_window(&source.input)?;
    let snapshot = run.get();
    let chunk_seconds = snapshot["chunk_seconds"].as_u64().unwrap_or(30);
    let transcribe = snapshot["transcribe"] != false;
    let record_video = snapshot["record_video"] == true;
    let record_audio = snapshot["record_audio"] == true || record_video;
    let directory = coordinator.config.knowledge.join("local-app").join(&run.id);
    fs::create_dir_all(directory.parent().unwrap())?;
    fs::create_dir(&directory)?;
    let transcript = transcribe.then(|| directory.join("transcript.txt"));
    if let Some(path) = &transcript {
        native::atomic_write(path, "")?;
    }
    run.update(json!({"title":snapshot["title_override"].as_str().unwrap_or(&source.title),"author":source.app,"is_live":true,"transcript_path":transcript}))?;
    let audio_log = directory.join("audio.log");
    let video_log = directory.join("video.log");
    let marker = directory.join("started");
    let mut audio = ManagedChild::spawn(
        command(&coordinator.config.capture)
            .arg(source.input.pid.to_string())
            .arg(chunk_seconds.to_string())
            .arg(&directory)
            .arg(if record_audio { "1" } else { "0" })
            .arg(if transcribe { "1" } else { "0" })
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(File::create(&audio_log)?),
    )?;
    let deadline = Instant::now() + Duration::from_secs(12);
    while !marker.is_file() {
        if run.stop.load(Ordering::Acquire) {
            let _ = audio.finish(None, Duration::from_secs(8))?;
            return Ok(());
        }
        if audio.child.try_wait()?.is_some() || Instant::now() >= deadline {
            return Err(child_error(&audio_log, "앱 오디오 캡처 초기화 실패"));
        }
        thread::sleep(POLL);
    }
    let start = fs::read_to_string(&marker)?.trim().parse::<f64>()? / 1000.0;
    let started = chrono::DateTime::<chrono::Utc>::from_timestamp_millis((start * 1000.0) as i64)
        .context("Invalid capture timestamp")?
        .to_rfc3339();
    run.update(json!({"capture_started_at":started}))?;
    let mut video_offset = None;
    let mut video = if record_video {
        if !native::source_exists(&source.input, true) {
            bail!("선택한 창이 닫혔습니다.");
        }
        video_offset = Some((store::now() - start).max(0.0));
        Some(ManagedChild::spawn(
            ffmpeg()
                .args([
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-n",
                    "-f",
                    "gdigrab",
                    "-framerate",
                    "15",
                    "-draw_mouse",
                    "0",
                    "-i",
                ])
                .arg(format!("hwnd={}", source.input.window_id))
                .args([
                    "-an",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "ultrafast",
                    "-pix_fmt",
                    "yuv420p",
                    "-vf",
                    "pad=ceil(iw/2)*2:ceil(ih/2)*2",
                ])
                .arg(directory.join("window-video.mkv"))
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(File::create(&video_log)?),
        )?)
    } else {
        None
    };
    run.status("capturing", "선택한 앱의 오디오를 수집하고 있습니다.")?;
    let mut timeline = Timeline::new(run, transcript);
    let mut index = 0u64;
    let done = AtomicBool::new(false);
    let terminate = AtomicBool::new(false);
    let result = thread::scope(|scope| -> Result<()> {
        let reference = &source.input;
        let done_ref = &done;
        let terminate_ref = &terminate;
        let monitor = scope.spawn(move || -> Result<()> {
            let mut problem = None;
            loop {
                if run.stop.load(Ordering::Acquire) || terminate_ref.load(Ordering::Acquire) {
                    break;
                }
                if audio.child.try_wait()?.is_some() {
                    problem = Some(child_error(
                        &audio_log,
                        "앱 오디오 캡처가 예기치 않게 종료되었습니다.",
                    ));
                    break;
                }
                if !native::source_exists(reference, record_video) {
                    problem = Some(anyhow!("선택한 앱 또는 영상 창이 종료되었습니다."));
                    break;
                }
                if let Some(v) = &mut video {
                    if v.child.try_wait()?.is_some() {
                        problem = Some(child_error(&video_log, "창 영상 녹화가 종료되었습니다."));
                        break;
                    }
                }
                thread::sleep(POLL);
            }
            let audio_status = audio.finish(None, Duration::from_secs(8));
            let video_status = video
                .as_mut()
                .map(|v| v.finish(Some(b"q\n"), Duration::from_secs(8)));
            done_ref.store(true, Ordering::Release);
            if let Some(error) = problem {
                return Err(error);
            }
            if !audio_status?.success() {
                return Err(child_error(&audio_log, "앱 오디오 캡처 종료 실패"));
            }
            if let Some(status) = video_status {
                if !status?.success() {
                    return Err(child_error(&video_log, "창 영상 녹화 종료 실패"));
                }
            }
            Ok(())
        });
        let result = (|| -> Result<()> {
            loop {
                let chunk = directory.join(format!("chunk-{index:08}.wav"));
                if transcribe && chunk.is_file() {
                    timeline.chunk(coordinator, run, &chunk)?;
                    index += 1;
                    continue;
                }
                if !transcribe && record_audio {
                    let path = directory.join("recording.wav");
                    if let Ok(duration) = native::wav_duration(&path) {
                        if duration > timeline.elapsed {
                            timeline.elapsed = duration;
                            run.update(json!({"captured_seconds":duration,"chunk_count":(duration/chunk_seconds as f64) as u64}))?;
                        }
                    }
                }
                if done.load(Ordering::Acquire) || monitor.is_finished() {
                    if transcribe && chunk.is_file() {
                        continue;
                    }
                    break;
                }
                thread::sleep(POLL);
            }
            Ok(())
        })();
        terminate.store(true, Ordering::Release);
        let capture_result = monitor
            .join()
            .map_err(|_| anyhow!("Capture monitor failed"))?;
        result?;
        capture_result
    });
    let saved = recording_artifacts(coordinator, run, &directory, start, video_offset);
    if let Err(error) = result {
        let _ = saved;
        return Err(error);
    }
    saved
}

fn probe(coordinator: &Coordinator, source: &str, stop: &AtomicBool) -> Result<Value> {
    let downloader = coordinator.config.downloader();
    if !downloader.is_file() {
        bail!("Rust YouTube 수집 실행 파일이 없습니다.");
    }
    let output = checked_output(
        command(downloader).arg("probe").arg(source),
        stop,
        Duration::from_secs(40),
    )?;
    serde_json::from_slice(&output.stdout).context("Invalid YouTube metadata")
}

fn is_live(metadata: &Value) -> bool {
    metadata["is_live"] == true || metadata["live_status"] == "is_live"
}
fn sanitize(value: &str) -> String {
    let s: String = value
        .to_lowercase()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .take(60)
        .collect();
    if s.trim_matches('-').is_empty() {
        "untitled".into()
    } else {
        s
    }
}

pub fn youtube(coordinator: &Coordinator, run: &Run) -> Result<()> {
    let snapshot = run.get();
    let url = snapshot["source_url"]
        .as_str()
        .context("URL missing")?
        .to_owned();
    let mut metadata = probe(coordinator, &url, &run.stop)?;
    if run.stop.load(Ordering::Acquire) {
        return Ok(());
    }
    let resume = snapshot["resume_count"].as_u64().unwrap_or(0) > 0;
    if (resume || snapshot["auto_video_id"].is_string()) && !is_live(&metadata) {
        bail!("종료된 방송은 자동 재생하지 않습니다.");
    }
    let title = snapshot["title_override"]
        .as_str()
        .or(metadata["title"].as_str())
        .unwrap_or("YouTube transcription");
    let author = metadata["channel"]
        .as_str()
        .or(metadata["uploader"].as_str())
        .unwrap_or("YouTube");
    let video_id = metadata["id"]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| youtube_id(&url));
    let transcript = if resume {
        let path = PathBuf::from(
            snapshot["transcript_path"]
                .as_str()
                .context("Recovery transcript path missing")?,
        );
        let base = fs::canonicalize(&coordinator.config.knowledge)?;
        let parent = fs::canonicalize(path.parent().context("Recovery parent missing")?)?;
        if !parent.starts_with(base)
            || path.extension().and_then(|v| v.to_str()) != Some("txt")
            || fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink())
        {
            bail!("Invalid recovery transcript location");
        }
        path
    } else {
        coordinator.config.knowledge.join(format!(
            "{}-transcript-{}-{}-{}-{}.txt",
            chrono::Local::now().format("%Y%m%d-%H%M%S"),
            sanitize(author),
            sanitize(title),
            sanitize(&video_id),
            run.id
        ))
    };
    if !resume {
        native::atomic_write(&transcript, "")?;
    } else {
        native::atomic_write(&transcript, snapshot["transcript"].as_str().unwrap_or(""))?;
    }
    run.update(json!({"title":title,"author":author,"is_live":is_live(&metadata),"video_id":video_id,"channel_id":metadata["channel_id"],"transcript_path":transcript}))?;
    let mut timeline = Timeline::new(run, Some(transcript));
    let chunk_seconds = snapshot["chunk_seconds"].as_u64().unwrap_or(30);
    let mut failures = 0;
    let mut first = true;
    while !run.stop.load(Ordering::Acquire) {
        let directory = coordinator.config.data.join("native-tmp").join(format!(
            "{}-{}",
            run.id,
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&directory)?;
        run.status("capturing", "오디오를 수집하고 있습니다.")?;
        let from_start =
            first && !resume && snapshot["start_from_beginning"] == true && is_live(&metadata);
        first = false;
        let previous_chunks = timeline.chunks;
        let result = youtube_stream(
            coordinator,
            run,
            &url,
            &directory,
            chunk_seconds,
            from_start,
            &mut timeline,
        );
        // Completed chunks have already been removed. Keep unfinished or failed
        // chunks in the worktree for diagnosis rather than silently losing audio.
        if result.is_ok() {
            if let Ok(entries) = fs::read_dir(&directory) {
                for entry in entries.flatten() {
                    if entry.file_name().to_string_lossy().ends_with(".log") {
                        let _ = fs::remove_file(entry.path());
                    }
                }
            }
            let _ = fs::remove_dir(&directory);
        }
        if run.stop.load(Ordering::Acquire) {
            return result;
        }
        if !is_live(&metadata) {
            return result;
        }
        match probe(coordinator, &url, &run.stop) {
            Ok(next) if !is_live(&next) => return Ok(()),
            Ok(next) => metadata = next,
            Err(_) => {}
        }
        if timeline.chunks > previous_chunks {
            failures = 0;
        }
        failures += 1;
        if failures >= 3 {
            return result.and_then(|_| {
                Err(anyhow!(
                    "Live connection ended before broadcast termination"
                ))
            });
        }
        run.status("reconnecting", "연결이 끊겨 재시도합니다.")?;
        for _ in 0..100 {
            if run.stop.load(Ordering::Acquire) {
                return Ok(());
            }
            thread::sleep(Duration::from_millis(100));
        }
    }
    Ok(())
}

fn youtube_stream(
    coordinator: &Coordinator,
    run: &Run,
    url: &str,
    directory: &Path,
    seconds: u64,
    from_start: bool,
    timeline: &mut Timeline,
) -> Result<()> {
    let ff_log = directory.join("ffmpeg.log");
    let resolved = checked_output(
        command(coordinator.config.downloader())
            .arg("resolve")
            .arg(url),
        &run.stop,
        Duration::from_secs(40),
    )?;
    let stream: Value = serde_json::from_slice(&resolved.stdout)?;
    let media = stream["url"]
        .as_str()
        .context("YouTube media URL missing")?;
    let kind = stream["kind"]
        .as_str()
        .context("YouTube media type missing")?;
    let mut capture = ffmpeg();
    capture.args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-rw_timeout",
        "30000000",
    ]);
    if kind == "hls" {
        capture.args(["-live_start_index", if from_start { "0" } else { "-3" }]);
    } else if from_start && kind == "dash" {
        bail!("이 방송은 시작 지점부터 읽을 수 있는 HLS DVR 재생 목록을 제공하지 않습니다.");
    }
    let pattern = directory.join("chunk-%08d.wav");
    let mut ff = ManagedChild::spawn(
        capture
            .arg("-i")
            .arg(media)
            .args([
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-c:a",
                "pcm_s16le",
                "-f",
                "segment",
                "-segment_format",
                "wav",
                "-reset_timestamps",
                "1",
                "-segment_time",
            ])
            .arg(seconds.to_string())
            .arg(&pattern)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(File::create(&ff_log)?),
    )?;
    let terminate = AtomicBool::new(false);
    let done = AtomicBool::new(false);
    let mut index = 0;
    thread::scope(|scope| -> Result<()> {
        let done_ref = &done;
        let terminate_ref = &terminate;
        let monitor = scope.spawn(move || -> Result<()> {
            loop {
                if run.stop.load(Ordering::Acquire) || terminate_ref.load(Ordering::Acquire) {
                    let _ = ff.finish(Some(b"q\n"), Duration::from_secs(8));
                    break;
                }
                if ff.child.try_wait()?.is_some() {
                    break;
                }
                thread::sleep(POLL);
            }
            let ff_status = ff.finish(None, Duration::from_secs(10));
            done_ref.store(true, Ordering::Release);
            if run.stop.load(Ordering::Acquire) || terminate_ref.load(Ordering::Acquire) {
                return Ok(());
            }
            if !ff_status?.success() {
                bail!("YouTube media capture failed; inspect the local capture log.");
            }
            Ok(())
        });
        let processed = (|| -> Result<()> {
            loop {
                let path = directory.join(format!("chunk-{index:08}.wav"));
                let next = directory.join(format!("chunk-{:08}.wav", index + 1));
                let finished = done.load(Ordering::Acquire) || monitor.is_finished();
                if path.is_file() && (next.is_file() || finished) {
                    if native::wav_duration(&path).is_ok_and(|d| d > 0.0) {
                        timeline.chunk(coordinator, run, &path)?;
                    }
                    index += 1;
                    continue;
                }
                if finished {
                    break;
                }
                thread::sleep(POLL);
            }
            Ok(())
        })();
        terminate.store(true, Ordering::Release);
        let result = monitor
            .join()
            .map_err(|_| anyhow!("YouTube capture monitor failed"))?;
        processed?;
        result
    })
}
