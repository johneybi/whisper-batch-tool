use crate::{config::Config, native::wav_pcm};
use anyhow::{anyhow, bail, Context, Result};
use ort::{
    ep::{self, ExecutionProvider},
    memory::{AllocationDevice, AllocatorType, MemoryInfo, MemoryType},
    session::{builder::SessionBuilder, Session},
    value::Tensor,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::{Mutex, OnceLock},
};

const RATE: usize = 16_000;
const VAD_WINDOW: usize = 512;
const VAD_CONTEXT: usize = 64;
const MODEL_FILES: [&str; 5] = [
    "preprocessor.onnx",
    "encoder.int8.onnx",
    "decoder.int8.onnx",
    "vocab.txt",
    "silero_vad_v6.onnx",
];
static INITIALIZED: OnceLock<Mutex<bool>> = OnceLock::new();

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Segment {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

pub fn check(config: &Config) -> Result<()> {
    for file in MODEL_FILES {
        if !config.nano_model().join(file).is_file() {
            bail!("Cohere Nano 모델 파일 미설치: {file}");
        }
    }
    initialize_runtime(config)?;
    if !ep::CUDA::default().is_available()? {
        bail!("CUDA ONNX Runtime 실행 제공자를 사용할 수 없습니다.");
    }
    Ok(())
}

fn initialize_runtime(config: &Config) -> Result<()> {
    let mut initialized = INITIALIZED
        .get_or_init(|| Mutex::new(false))
        .lock()
        .map_err(|_| anyhow!("ORT initialization lock poisoned"))?;
    if *initialized {
        return Ok(());
    }
    let runtime = config.runtime.join("nano");
    let path = runtime.join(if cfg!(windows) {
        "onnxruntime.dll"
    } else {
        "libonnxruntime.so"
    });
    if !path.is_file() {
        bail!("네이티브 ONNX Runtime 미설치: {}", path.display());
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::System::LibraryLoader::{
            AddDllDirectory, SetDefaultDllDirectories, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
        };
        let wide: Vec<u16> = runtime.as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe {
            if SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_DEFAULT_DIRS) == 0
                || AddDllDirectory(wide.as_ptr()).is_null()
            {
                return Err(std::io::Error::last_os_error().into());
            }
        }
    }
    ort::init_from(fs::canonicalize(path)?)?
        .with_name("native-cohere-nano")
        .commit();
    *initialized = true;
    Ok(())
}

fn options() -> Result<SessionBuilder> {
    let builder = Session::builder()?;
    let builder = builder.with_intra_threads(1).map_err(|e| anyhow!("{e}"))?;
    let builder = builder.with_inter_threads(1).map_err(|e| anyhow!("{e}"))?;
    let builder = builder
        .with_memory_pattern(false)
        .map_err(|e| anyhow!("{e}"))?;
    let builder = builder
        .with_config_entry("session.intra_op.allow_spinning", "0")
        .map_err(|e| anyhow!("{e}"))?;
    Ok(builder
        .with_config_entry("session.inter_op.allow_spinning", "0")
        .map_err(|e| anyhow!("{e}"))?)
}

fn gpu(path: &Path) -> Result<Session> {
    let cuda = ep::CUDA::default()
        .with_arena_extend_strategy(ep::ArenaExtendStrategy::SameAsRequested)
        .with_conv_algorithm_search(ep::cuda::ConvAlgorithmSearch::Heuristic)
        .with_conv_max_workspace(false)
        .build()
        .error_on_failure();
    let mut builder = options()?
        .with_execution_providers([cuda])
        .map_err(|e| anyhow!("{e}"))?;
    Ok(builder.commit_from_file(path)?)
}

pub struct Nano {
    preprocessor: Session,
    encoder: Session,
    decoder: Session,
    vad: Session,
    ids: HashMap<String, i64>,
    pieces: HashMap<i64, String>,
    eos: i64,
}

impl Nano {
    pub fn load(config: &Config) -> Result<Self> {
        check(config)?;
        let model = config.nano_model();
        let preprocessor = options()?.commit_from_file(model.join("preprocessor.onnx"))?;
        let vad = options()?.commit_from_file(model.join("silero_vad_v6.onnx"))?;
        let encoder = gpu(&model.join("encoder.int8.onnx"))?;
        let decoder = gpu(&model.join("decoder.int8.onnx"))?;
        let mut ids = HashMap::new();
        let mut pieces = HashMap::new();
        for line in fs::read_to_string(model.join("vocab.txt"))?.lines() {
            let (piece, id) = line.rsplit_once(' ').context("Invalid Nano vocabulary")?;
            let id = id.parse::<i64>()?;
            ids.insert(piece.into(), id);
            pieces.insert(id, piece.into());
        }
        let eos = *ids
            .get("<|endoftext|>")
            .context("Missing end-of-text token")?;
        eprintln!("Cohere Nano native ONNX Runtime encoder and decoder registered with CUDA");
        Ok(Self {
            preprocessor,
            encoder,
            decoder,
            vad,
            ids,
            pieces,
            eos,
        })
    }

    fn prompt(&self, language: &str) -> Result<Vec<i64>> {
        let language = if language.is_empty() || language == "auto" {
            "<|unklang|>".into()
        } else {
            format!("<|{language}|>")
        };
        [
            "▁",
            "<|startofcontext|>",
            "<|startoftranscript|>",
            "<|pnc|>",
            "<|verbatim|>",
            &language,
        ]
        .into_iter()
        .map(|piece| {
            self.ids
                .get(piece)
                .copied()
                .with_context(|| format!("Unsupported Nano token: {piece}"))
        })
        .collect()
    }

    fn text(&self, tokens: &[i64]) -> String {
        let mut bytes = Vec::new();
        for id in tokens {
            if let Some(piece) = self.pieces.get(id) {
                if let Some(hex) = piece.strip_prefix("<0x").and_then(|v| v.strip_suffix('>')) {
                    if let Ok(byte) = u8::from_str_radix(hex, 16) {
                        bytes.push(byte);
                        continue;
                    }
                }
                if !piece.starts_with("<|") && piece != "<pad>" && piece != "<unk>" {
                    bytes.extend(piece.replace('▁', " ").bytes());
                }
            }
        }
        String::from_utf8_lossy(&bytes).trim().to_owned()
    }

    fn decode(
        &mut self,
        pcm: &[f32],
        language: &str,
        stop: &std::sync::atomic::AtomicBool,
    ) -> Result<String> {
        if pcm.len() < 320 {
            return Ok(String::new());
        }
        let gpu_mem = MemoryInfo::new(
            AllocationDevice::CUDA,
            0,
            AllocatorType::Device,
            MemoryType::Default,
        )?;
        let cpu_mem = MemoryInfo::new(
            AllocationDevice::CPU,
            0,
            AllocatorType::Arena,
            MemoryType::Default,
        )?;
        let waveform = Tensor::from_array(([1, pcm.len()], pcm.to_vec().into_boxed_slice()))?;
        let mut pre = self
            .preprocessor
            .run(ort::inputs!["waveform" => waveform])?;
        let features = pre
            .remove("features")
            .context("Nano preprocessor missing features")?;
        drop(pre);
        let mut binding = self.encoder.create_binding()?;
        binding.bind_input("features", &features)?;
        binding.bind_output_to_device("cross_k", &gpu_mem)?;
        binding.bind_output_to_device("cross_v", &gpu_mem)?;
        let mut encoded = self.encoder.run_binding(&binding)?;
        binding.synchronize_outputs()?;
        let cross_k = encoded
            .remove("cross_k")
            .context("Encoder missing K cache")?;
        let cross_v = encoded
            .remove("cross_v")
            .context("Encoder missing V cache")?;
        drop(encoded);
        drop(binding);
        let mut past_k = Tensor::<f32>::from_array((
            [4usize, 1, 4, 0, 128],
            Vec::<f32>::new().into_boxed_slice(),
        ))?
        .into_dyn();
        let mut past_v = Tensor::<f32>::from_array((
            [4usize, 1, 4, 0, 128],
            Vec::<f32>::new().into_boxed_slice(),
        ))?
        .into_dyn();
        let mut ids = self.prompt(language)?;
        let mut tokens = Vec::new();
        for _ in 0..512 {
            if stop.load(std::sync::atomic::Ordering::Acquire) {
                bail!("Canceled");
            }
            let input = Tensor::from_array(([1, ids.len()], ids.into_boxed_slice()))?;
            let mut binding = self.decoder.create_binding()?;
            binding.bind_input("input_ids", &input)?;
            binding.bind_input("past_k", &past_k)?;
            binding.bind_input("past_v", &past_v)?;
            binding.bind_input("cross_k", &cross_k)?;
            binding.bind_input("cross_v", &cross_v)?;
            binding.bind_output_to_device("logits", &cpu_mem)?;
            binding.bind_output_to_device("present_k", &gpu_mem)?;
            binding.bind_output_to_device("present_v", &gpu_mem)?;
            let mut decoded = self.decoder.run_binding(&binding)?;
            binding.synchronize_outputs()?;
            let (_, logits) = decoded["logits"].try_extract_tensor::<f32>()?;
            let token = logits
                .iter()
                .enumerate()
                .max_by(|(_, a), (_, b)| a.total_cmp(b))
                .context("Decoder logits are empty")?
                .0 as i64;
            if token == self.eos {
                drop(decoded);
                return Ok(self.text(&tokens));
            }
            tokens.push(token);
            ids = vec![token];
            past_k = decoded
                .remove("present_k")
                .context("Decoder missing K cache")?;
            past_v = decoded
                .remove("present_v")
                .context("Decoder missing V cache")?;
        }
        eprintln!("Cohere Nano reached 512-token limit");
        Ok(self.text(&tokens))
    }

    fn speech_windows(&mut self, audio: &[f32]) -> Result<Vec<(usize, usize)>> {
        if audio.is_empty() {
            return Ok(Vec::new());
        }
        let count = audio.len() / VAD_WINDOW + 1;
        let mut padded = audio.to_vec();
        padded.resize(count * VAD_WINDOW, 0.0);
        let mut input = Vec::with_capacity(count * (VAD_WINDOW + VAD_CONTEXT));
        for i in 0..count {
            if i == 0 {
                input.extend([0.0; VAD_CONTEXT]);
            } else {
                input.extend_from_slice(&padded[i * VAD_WINDOW - VAD_CONTEXT..i * VAD_WINDOW]);
            }
            input.extend_from_slice(&padded[i * VAD_WINDOW..(i + 1) * VAD_WINDOW]);
        }
        let input =
            Tensor::from_array(([count, VAD_WINDOW + VAD_CONTEXT], input.into_boxed_slice()))?;
        let h = Tensor::<f32>::from_array(([1usize, 1, 128], vec![0.0; 128].into_boxed_slice()))?;
        let c = Tensor::<f32>::from_array(([1usize, 1, 128], vec![0.0; 128].into_boxed_slice()))?;
        let outputs = self
            .vad
            .run(ort::inputs!["input" => input, "h" => h, "c" => c])?;
        let (_, probabilities) = outputs[0].try_extract_tensor::<f32>()?;
        Ok(split_speech(probabilities, audio.len()))
    }

    pub fn transcribe(
        &mut self,
        wav: &Path,
        language: &str,
        stop: &std::sync::atomic::AtomicBool,
    ) -> Result<Vec<Segment>> {
        let audio = wav_pcm(wav)?;
        let mut result = Vec::new();
        for (start, end) in self.speech_windows(&audio)? {
            let text = self.decode(&audio[start..end], language, stop)?;
            if !text.is_empty() {
                result.push(Segment {
                    start: start as f64 / RATE as f64,
                    end: end as f64 / RATE as f64,
                    text,
                });
            }
        }
        Ok(result)
    }
}

// Match the existing Silero threshold, 500 ms silence, 200 ms padding,
// and maximum 20-second model window, including short internal pauses.
fn split_speech(probabilities: &[f32], samples: usize) -> Vec<(usize, usize)> {
    let max_speech = 20 * RATE - VAD_WINDOW - 6400;
    let mut current = None;
    let mut temp_end = 0;
    let mut prev_end = 0;
    let mut next_start = 0;
    let mut result = Vec::new();
    for (i, &probability) in probabilities.iter().enumerate() {
        let at = i * VAD_WINDOW;
        if probability >= 0.5 && temp_end != 0 {
            temp_end = 0;
            if next_start < prev_end {
                next_start = at;
            }
        }
        if probability >= 0.5 && current.is_none() {
            current = Some(at);
            continue;
        }
        if let Some(start) = current {
            if at.saturating_sub(start) > max_speech {
                if prev_end != 0 {
                    result.push((start, prev_end));
                    current = (next_start >= prev_end).then_some(next_start);
                } else {
                    result.push((start, at));
                    current = None;
                    prev_end = 0;
                    next_start = 0;
                    temp_end = 0;
                    continue;
                }
                prev_end = 0;
                next_start = 0;
                temp_end = 0;
            }
        }
        if let Some(start) = current {
            if probability < 0.35 {
                if temp_end == 0 {
                    temp_end = at;
                }
                if at.saturating_sub(temp_end) > 1568 {
                    prev_end = temp_end;
                }
                if at.saturating_sub(temp_end) >= 8000 {
                    if temp_end > start {
                        result.push((start, temp_end));
                    }
                    current = None;
                    prev_end = 0;
                    next_start = 0;
                    temp_end = 0;
                }
            }
        }
    }
    if let Some(start) = current {
        if samples > start {
            result.push((start, samples));
        }
    }
    let mut result: Vec<_> = result
        .into_iter()
        .filter(|(start, end)| *start < samples && start < end)
        .map(|(start, end)| (start, end.min(samples)))
        .collect();
    for i in 0..result.len() {
        if i == 0 {
            result[i].0 = result[i].0.saturating_sub(3200);
        }
        if i + 1 < result.len() {
            let gap = result[i + 1].0.saturating_sub(result[i].1);
            let pad = (gap / 2).min(3200);
            result[i].1 += pad;
            result[i + 1].0 = result[i + 1].0.saturating_sub(pad);
        } else {
            result[i].1 = (result[i].1 + 3200).min(samples);
        }
    }
    result
}
