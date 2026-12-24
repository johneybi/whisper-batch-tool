use crate::{
    capture,
    config::Config,
    nano::{self, Nano, Segment},
    native::{self, AppInput, AppWindow},
    store::{self, Store},
    whisper::{self, WhisperOptions},
};
use anyhow::{anyhow, bail, Context, Result};
use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
    thread,
    time::Duration,
};

#[derive(Deserialize)]
pub struct CreateRun {
    pub source_url: Option<String>,
    #[serde(default)]
    pub source_type: Option<String>,
    pub app_input: Option<AppInput>,
    pub title: Option<String>,
    pub chunk_seconds: Option<u32>,
    pub start_from_beginning: Option<bool>,
    pub asr_backend: Option<String>,
    pub auto_video_id: Option<String>,
    #[serde(default)]
    pub record_audio: bool,
    #[serde(default)]
    pub record_video: bool,
    pub transcribe: Option<bool>,
}

pub struct Run {
    pub id: String,
    pub source: Option<AppWindow>,
    pub stop: AtomicBool,
    pub snapshot: Mutex<Value>,
    store: Store,
}

impl Run {
    pub fn get(&self) -> Value {
        self.snapshot.lock().unwrap().clone()
    }
    pub fn update(&self, change: Value) -> Result<()> {
        let mut guard = self
            .snapshot
            .lock()
            .map_err(|_| anyhow!("Run lock poisoned"))?;
        if change["status"] == "stopping" && !store::active(&guard) {
            return Ok(());
        }
        let mut next = guard.clone();
        if let Some(fields) = change.as_object() {
            for (key, value) in fields {
                next[key] = value.clone();
            }
        }
        next["sequence"] = json!(guard["sequence"].as_u64().unwrap_or(0) + 1);
        next["updated_at"] = json!(store::utc_now());
        self.store.save(&next)?;
        *guard = next;
        Ok(())
    }
    pub fn status(&self, status: &str, message: &str) -> Result<()> {
        if self.stop.load(Ordering::Acquire) && status != "stopping" {
            return Ok(());
        }
        self.update(json!({"status":status,"message":message}))
    }
}

pub struct Coordinator {
    pub config: Config,
    pub store: Store,
    runs: Mutex<HashMap<String, Arc<Run>>>,
    slots: Mutex<usize>,
    changed: Condvar,
    model: Mutex<Option<Nano>>,
    primary_waiting: AtomicUsize,
}

impl Coordinator {
    pub fn new(config: Config) -> Result<Arc<Self>> {
        fs::create_dir_all(&config.knowledge)?;
        let store = Store::open(&config.database)?;
        let coordinator = Arc::new(Self {
            config,
            store,
            runs: Mutex::new(HashMap::new()),
            slots: Mutex::new(0),
            changed: Condvar::new(),
            model: Mutex::new(None),
            primary_waiting: AtomicUsize::new(0),
        });
        crate::quality::start(coordinator.clone());
        Ok(coordinator)
    }

    pub fn backend_options(&self) -> Vec<Value> {
        let whisper = whisper::runtime_info(&self.config);
        let available = whisper["installed"] == true
            && (self.config.whisper_device != "cuda" || whisper["cudaAvailable"] == true);
        let nano = nano::check(&self.config);
        vec![
            json!({"backend":"whisper","model":format!("model `{}` on device `{}`",self.config.whisper_model,self.config.whisper_device),"available":available,"detail":if available {"네이티브 Whisper 런타임 준비됨"} else {"Whisper 실행 파일 또는 CUDA를 확인해주세요."}}),
            json!({"backend":"cohere_nano","model":"Cohere Transcribe 2 Nano (INT8, CUDA)","available":nano.is_ok(),"detail":nano.err().map(|e|e.to_string()).unwrap_or("Rust ONNX CUDA 런타임 준비됨".into())}),
        ]
    }

    pub fn list(&self, include_private: bool) -> Result<Vec<Value>> {
        self.list_with_history(include_private, false)
    }

    pub fn list_with_history(
        &self,
        include_private: bool,
        all_history: bool,
    ) -> Result<Vec<Value>> {
        let runs = self.runs.lock().unwrap();
        let mut result: Vec<_> = runs.values().map(|r| r.get()).collect();
        for archived in self.store.list(all_history)? {
            if !result.iter().any(|v| v["id"] == archived["id"]) {
                result.push(archived);
            }
        }
        result.retain(|v| include_private || !store::private(v));
        result.sort_by(|a, b| b["created_at"].as_str().cmp(&a["created_at"].as_str()));
        Ok(result)
    }

    pub fn get(&self, id: &str) -> Result<Option<Value>> {
        if let Some(run) = self.runs.lock().unwrap().get(id) {
            return Ok(Some(run.get()));
        }
        self.store.get(id)
    }

    pub fn active(&self, include_private: bool) -> Vec<Value> {
        self.runs
            .lock()
            .unwrap()
            .values()
            .map(|r| r.get())
            .filter(|v| store::active(v) && (include_private || !store::private(v)))
            .map(|v| json!({"id":v["id"],"status":v["status"],"title":v["title"]}))
            .collect()
    }

    pub fn create(
        self: &Arc<Self>,
        request: CreateRun,
        auto_run_id: Option<String>,
    ) -> Result<Value> {
        let app = request.source_type.as_deref() == Some("windows_app");
        if request
            .source_type
            .as_deref()
            .is_some_and(|kind| kind != "windows_app" && kind != "youtube")
        {
            bail!("Unsupported source type");
        }
        let transcribe = request.transcribe.unwrap_or(true);
        let chunk = request.chunk_seconds.unwrap_or(30);
        if !(10..=600).contains(&chunk) {
            bail!("Chunk length must be 10–600 seconds");
        }
        let source_url = request.source_url.unwrap_or_default();
        let backend = request
            .asr_backend
            .unwrap_or_else(|| self.config.backend.clone());
        if !["whisper", "cohere_nano"].contains(&backend.as_str()) {
            bail!("Unsupported ASR backend");
        }
        if transcribe && backend == "cohere_nano" {
            nano::check(&self.config)?;
        }
        if transcribe && backend == "whisper" && self.config.whisper_cli().is_none() {
            bail!("Whisper native runtime missing");
        }
        let source = if app {
            if !self.config.capture.is_file() {
                bail!("Rust capture executable missing");
            }
            if !source_url.is_empty()
                || request.auto_video_id.is_some()
                || !(transcribe || request.record_audio || request.record_video)
            {
                bail!("Invalid application capture request");
            }
            Some(native::resolve_window(
                &request.app_input.context("앱 입력이 필요합니다.")?,
            )?)
        } else {
            validate_youtube(&source_url)?;
            None
        };
        let id =
            auto_run_id.unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string()[..12].into());
        let title = request
            .title
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                source
                    .as_ref()
                    .map(|s| s.title.as_str())
                    .unwrap_or("방송 정보 확인 중")
            });
        if title.chars().count() > 200 {
            bail!("Title too long");
        }
        let snapshot = json!({"id":id,"source_url":source_url,"source_type":if app {"windows_app"} else {"youtube"},
            "title_override":request.title,"title":title,"author":source.as_ref().map(|s|s.app.as_str()).unwrap_or("YouTube"),
            "chunk_seconds":chunk,"start_from_beginning":!app && request.start_from_beginning.unwrap_or(true),"auto_video_id":request.auto_video_id,
            "asr_backend":if transcribe {Some(backend)} else {None},"transcribe":transcribe,"record_audio":request.record_audio || request.record_video,"record_video":request.record_video,
            "status":"queued","message":"캡처 슬롯을 기다리고 있습니다.","transcript":"","transcript_path":null,"captured_seconds":0.0,"chunk_count":0,"sequence":0,
            "created_at":store::utc_now(),"updated_at":store::utc_now(),"resume_count":0,"recovery_gaps":[],"is_live":null,"audio_path":null,"video_path":null,"capture_started_at":null,"recording_warning":null});
        self.admit(snapshot, source)
    }

    fn admit(self: &Arc<Self>, snapshot: Value, source: Option<AppWindow>) -> Result<Value> {
        let id = snapshot["id"]
            .as_str()
            .context("Missing run ID")?
            .to_owned();
        let mut runs = self.runs.lock().unwrap();
        if let Some(existing) = runs.get(&id) {
            return Ok(existing.get());
        }
        if let Some(window) = &source {
            if runs.values().any(|r| {
                r.source.as_ref().is_some_and(|s| {
                    s.input.pid == window.input.pid
                        && s.input.process_started == window.input.process_started
                }) && store::active(&r.get())
            }) {
                bail!("같은 앱의 오디오를 이미 수집하고 있습니다.");
            }
        }
        self.store.save(&snapshot)?;
        let run = Arc::new(Run {
            id: id.clone(),
            source,
            stop: AtomicBool::new(false),
            snapshot: Mutex::new(snapshot.clone()),
            store: self.store.clone(),
        });
        runs.insert(id, run.clone());
        drop(runs);
        let coordinator = self.clone();
        thread::spawn(move || coordinator.execute(run));
        Ok(snapshot)
    }

    pub fn resume(self: &Arc<Self>, id: &str) -> Result<Value> {
        if let Some(run) = self.runs.lock().unwrap().get(id) {
            return Ok(run.get());
        }
        if let Some(previous) = self.store.get(id)? {
            let source = previous["source_url"].as_str().unwrap_or("");
            validate_youtube(source)?;
            let key = youtube_id(source);
            if self.runs.lock().unwrap().values().any(|run| {
                let run = run.get();
                store::active(&run) && youtube_id(run["source_url"].as_str().unwrap_or("")) == key
            }) {
                bail!("The same source is already being transcribed");
            }
        }
        let mut saved = self.store.claim(id)?;
        saved["resume_count"] = json!(saved["resume_count"].as_u64().unwrap_or(0) + 1);
        let previous = saved["updated_at"].clone();
        if let Some(gaps) = saved["recovery_gaps"].as_array_mut() {
            gaps.push(json!({"last_checkpoint_at":previous,"resume_requested_at":store::utc_now(),"mode":"live_edge","audio_gap_seconds":null}));
        }
        saved["status"] = json!("queued");
        saved["message"] = json!("이어받기 대기 중");
        saved["start_from_beginning"] = json!(false);
        saved["sequence"] = json!(saved["sequence"].as_u64().unwrap_or(0) + 1);
        let result = self.admit(saved, None);
        if result.is_err() {
            let _ = self.store.release_claim(id);
        }
        result
    }

    pub fn stop(&self, id: &str) -> Result<Value> {
        let run = self.runs.lock().unwrap().get(id).cloned();
        if let Some(run) = run {
            let snapshot = run.get();
            if !store::active(&snapshot) {
                return Ok(snapshot);
            }
            self.store.cancel(id)?;
            run.stop.store(true, Ordering::Release);
            self.changed.notify_all();
            run.update(
                json!({"status":"stopping","message":"현재 캡처와 남은 청크를 정리하고 있습니다."}),
            )?;
            return Ok(run.get());
        }
        self.store.get(id)?.context("Run not found")?;
        self.store.cancel(id)?;
        self.store.get(id)?.context("Run not found")
    }

    fn execute(&self, run: Arc<Run>) {
        let mut slots = self.slots.lock().unwrap();
        while *slots >= self.config.max_captures && !run.stop.load(Ordering::Acquire) {
            slots = self
                .changed
                .wait_timeout(slots, Duration::from_millis(200))
                .unwrap()
                .0;
        }
        if run.stop.load(Ordering::Acquire) {
            drop(slots);
            let _ = run
                .update(json!({"status":"stopped","message":"사용자 요청으로 수집을 멈췄습니다."}));
            return;
        }
        *slots += 1;
        drop(slots);
        let result = run
            .status("probing", "입력 정보를 확인하고 있습니다.")
            .and_then(|_| {
                if run.source.is_some() {
                    capture::app(self, &run)
                } else {
                    capture::youtube(self, &run)
                }
            });
        let stopped = run.stop.load(Ordering::Acquire);
        let (status, message) = match result {
            Ok(()) if stopped => ("stopped", "사용자 요청으로 수집을 멈췄습니다.".to_owned()),
            Ok(()) => ("completed", "전사가 끝났습니다.".to_owned()),
            Err(ref error) if stopped && error.to_string() == "Canceled" => {
                ("stopped", "사용자 요청으로 수집을 멈췄습니다.".to_owned())
            }
            Err(error) => ("failed", error.to_string()),
        };
        if let Err(error) = run.update(json!({"status":status,"message":message})) {
            eprintln!("Could not persist run status: {error}");
        }
        let mut slots = self.slots.lock().unwrap();
        *slots -= 1;
        self.changed.notify_one();
    }

    pub fn decode(&self, run: &Run, audio: &Path, offset: f64) -> Result<Vec<Segment>> {
        let snapshot = run.get();
        let backend = snapshot["asr_backend"]
            .as_str()
            .unwrap_or(&self.config.backend);
        self.primary_waiting.fetch_add(1, Ordering::AcqRel);
        let lock = self.model.lock();
        self.primary_waiting.fetch_sub(1, Ordering::AcqRel);
        let mut model = lock.map_err(|_| anyhow!("ASR lock poisoned"))?;
        // Complete the final captured chunk even after a manual stop.
        let decode_stop = AtomicBool::new(false);
        let mut segments = if backend == "cohere_nano" {
            if model.is_none() {
                *model = Some(Nano::load(&self.config)?);
            }
            model
                .as_mut()
                .unwrap()
                .transcribe(audio, &self.config.language, &decode_stop)?
        } else {
            *model = None;
            let prompt =
                crate::vocabulary::prompt(&self.config.data, &self.config.asr_profiles, &snapshot);
            whisper::transcribe(
                &self.config,
                audio,
                WhisperOptions {
                    model: &self.config.whisper_model,
                    language: &self.config.language,
                    device: &self.config.whisper_device,
                    translate: false,
                    previous_text: false,
                    prompt: prompt.as_deref(),
                },
                &decode_stop,
                None,
            )?
            .segments
        };
        let duration = native::wav_duration(audio)?;
        for segment in &mut segments {
            segment.start = segment.start.clamp(0.0, duration);
            segment.end = segment.end.clamp(segment.start, duration);
            segment.start += offset;
            segment.end += offset;
        }
        Ok(segments)
    }

    pub fn review(
        &self,
        audio: &Path,
        backend: &str,
        names: &str,
        run_id: &str,
    ) -> Result<Option<String>> {
        if self.primary_waiting.load(Ordering::Acquire) > 0 {
            return Ok(None);
        }
        let Ok(mut model) = self.model.try_lock() else {
            return Ok(None);
        };
        if self.primary_waiting.load(Ordering::Acquire) > 0 {
            return Ok(None);
        }
        let stop = AtomicBool::new(false);
        let segments = if backend == "cohere_nano" {
            if model.is_none() {
                *model = Some(Nano::load(&self.config)?);
            }
            model
                .as_mut()
                .unwrap()
                .transcribe(audio, &self.config.language, &stop)?
        } else {
            *model = None;
            let source = self.get(run_id)?.unwrap_or(Value::Null);
            let mut prompt =
                crate::vocabulary::prompt(&self.config.data, &self.config.asr_profiles, &source)
                    .unwrap_or_default();
            if !names.is_empty() {
                if !prompt.is_empty() {
                    prompt.push_str(", ");
                }
                prompt.push_str(names);
            }
            whisper::transcribe(
                &self.config,
                audio,
                WhisperOptions {
                    model: &self.config.whisper_model,
                    language: &self.config.language,
                    device: &self.config.whisper_device,
                    translate: false,
                    previous_text: false,
                    prompt: Some(&prompt),
                },
                &stop,
                None,
            )?
            .segments
        };
        Ok(Some(
            segments
                .into_iter()
                .map(|s| s.text)
                .collect::<Vec<_>>()
                .join(" "),
        ))
    }
}

pub fn validate_youtube(source: &str) -> Result<()> {
    let url = url::Url::parse(source)?;
    let host = url.host_str().unwrap_or("").trim_start_matches("www.");
    if !["http", "https"].contains(&url.scheme())
        || !["youtube.com", "m.youtube.com", "youtu.be"].contains(&host)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        bail!("Only YouTube URLs are supported");
    }
    Ok(())
}

pub use native_common::youtube_id;

pub fn timestamp(seconds: f64) -> String {
    let n = seconds.max(0.0) as u64;
    format!("{:02}:{:02}:{:02}", n / 3600, n / 60 % 60, n % 60)
}
pub fn format_segments(segments: &[Segment]) -> String {
    segments
        .iter()
        .map(|s| format!("[{} - {}] {}", timestamp(s.start), timestamp(s.end), s.text))
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn restore_segments(text: &str) -> Vec<Segment> {
    let re = Regex::new(r"^\[(\d{2,}):(\d{2}):(\d{2}) - (\d{2,}):(\d{2}):(\d{2})\] (.*)$").unwrap();
    let mut segments: Vec<Segment> = Vec::new();
    for line in text.lines() {
        if let Some(m) = re.captures(line) {
            let sec = |i: usize| m[i].parse::<f64>().unwrap_or(0.0);
            segments.push(Segment {
                start: sec(1) * 3600.0 + sec(2) * 60.0 + sec(3),
                end: sec(4) * 3600.0 + sec(5) * 60.0 + sec(6),
                text: m[7].to_owned(),
            });
        } else if let Some(segment) = segments.last_mut() {
            segment.text.push('\n');
            segment.text.push_str(line);
        }
    }
    segments
}

pub struct Timeline {
    pub path: Option<PathBuf>,
    pub segments: Vec<Segment>,
    pub elapsed: f64,
    pub chunks: u64,
    private: bool,
}
impl Timeline {
    pub fn new(run: &Run, path: Option<PathBuf>) -> Self {
        let v = run.get();
        Self {
            path,
            segments: restore_segments(v["transcript"].as_str().unwrap_or("")),
            elapsed: v["captured_seconds"].as_f64().unwrap_or(0.0),
            chunks: v["chunk_count"].as_u64().unwrap_or(0),
            private: store::private(&v),
        }
    }
    pub fn chunk(&mut self, coordinator: &Coordinator, run: &Run, audio: &Path) -> Result<()> {
        let duration = native::wav_duration(audio)?;
        if !self.private {
            let snapshot = run.get();
            if let Err(error) = crate::quality::retain(
                &coordinator.config.data,
                audio,
                &run.id,
                self.elapsed,
                snapshot["asr_backend"]
                    .as_str()
                    .unwrap_or(&coordinator.config.backend),
            ) {
                eprintln!("Optional review buffer unavailable: {error}");
            }
        }
        self.segments
            .extend(coordinator.decode(run, audio, self.elapsed)?);
        self.elapsed += duration;
        self.chunks += 1;
        let transcript = format_segments(&self.segments);
        if let Some(path) = &self.path {
            native::atomic_write(path, &transcript)?;
        }
        run.update(json!({"status":if run.stop.load(Ordering::Acquire){"stopping"}else{"transcribing"},"message":"새 전사 내용이 도착했습니다.","transcript":transcript,"transcript_path":self.path,"captured_seconds":self.elapsed,"chunk_count":self.chunks}))?;
        fs::remove_file(audio)?;
        Ok(())
    }
}
