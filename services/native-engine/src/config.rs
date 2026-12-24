use anyhow::{Context, Result};
use std::{
    env,
    path::{Path, PathBuf},
};

#[derive(Clone)]
pub struct Config {
    pub data: PathBuf,
    pub knowledge: PathBuf,
    pub database: PathBuf,
    pub models: PathBuf,
    pub runtime: PathBuf,
    pub capture: PathBuf,
    pub backend: String,
    pub whisper_model: String,
    pub whisper_device: String,
    pub language: String,
    pub max_captures: usize,
    pub capture_token: String,
    pub management_token: String,
    pub chat_token: String,
    pub asr_profiles: Vec<PathBuf>,
}

fn path_env(name: &str, fallback: PathBuf) -> PathBuf {
    env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or(fallback)
}

fn value(name: &str, default: &str) -> String {
    env::var(name).unwrap_or_else(|_| default.into())
}

pub fn executable_name(name: &str) -> String {
    if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.into()
    }
}

impl Config {
    pub fn load() -> Result<Self> {
        let executable = env::current_exe()?;
        let native_root = env::var_os("NATIVE_ENGINE_ROOT").map(PathBuf::from).or_else(|| executable.ancestors()
            .find(|p| p.file_name().is_some_and(|n| n == "native-engine")).map(Path::to_path_buf))
            .context("Native engine executable must be in the native-engine tree or set NATIVE_ENGINE_ROOT")?;
        let root = native_root
            .parent()
            .and_then(Path::parent)
            .context("Invalid engine root")?
            .to_path_buf();
        let data = path_env("DATA_DIR", root.join("services/live-engine/data"));
        let models = path_env("MODEL_CACHE_DIR", data.join("models"));
        Ok(Self {
            knowledge: path_env("KNOWLEDGE_DIR", data.join("knowledge")),
            database: path_env("DATABASE_PATH", data.join("app.db")),
            data,
            models,
            runtime: path_env("NATIVE_ENGINE_RUNTIME_DIR", native_root.join("runtime")),
            capture: path_env(
                "WHISPER_APP_CAPTURE_BINARY",
                root.join("services/native-capture/target/release")
                    .join(executable_name("app-audio-capture")),
            ),
            backend: value("ASR_BACKEND", "cohere_nano"),
            whisper_model: value("WHISPER_MODEL", "large-v3-turbo"),
            whisper_device: value("WHISPER_DEVICE", "cuda"),
            language: value("WHISPER_LANGUAGE", "ko"),
            max_captures: value("LIVE_MAX_CAPTURES", "3")
                .parse::<usize>()
                .unwrap_or(3)
                .clamp(1, 32),
            capture_token: value("WHISPER_LOCAL_CAPTURE_TOKEN", ""),
            management_token: value("WEBSUB_MANAGEMENT_TOKEN", ""),
            chat_token: value("WHISPER_LOCAL_CHAT_TOKEN", ""),
            asr_profiles: env::var("NATIVE_ASR_PROFILE_PATHS")
                .ok()
                .and_then(|raw| serde_json::from_str::<Vec<PathBuf>>(&raw).ok())
                .unwrap_or_default()
                .into_iter()
                .take(8)
                .collect(),
        })
    }

    pub fn nano_model(&self) -> PathBuf {
        self.models.join("cohere-nano-onnx")
    }
    pub fn downloader(&self) -> PathBuf {
        path_env(
            "NATIVE_YOUTUBE_BINARY",
            self.runtime.join(executable_name("youtube-source")),
        )
    }

    pub fn whisper_cli(&self) -> Option<PathBuf> {
        let name = executable_name("whisper-cli");
        let root = self.runtime.join("whisper");
        [
            root.clone(),
            root.join("Release"),
            root.join("bin"),
            root.join("bin/Release"),
        ]
        .into_iter()
        .map(|dir| dir.join(&name))
        .find(|p| p.is_file())
    }
}
