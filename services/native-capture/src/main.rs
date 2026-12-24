use std::error::Error;
use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{atomic::{AtomicBool, Ordering}, Arc};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const RATE: usize = 16_000;

// 48 kHz stereo PCM -> mono 16 kHz. Retain the partial group across WASAPI
// packets so packet boundaries cannot change the timeline or drop samples.
#[derive(Default)]
struct PcmConverter {
    sum: i32,
    frames: usize,
}

impl PcmConverter {
    fn convert(&mut self, input: &[u8], output: &mut Vec<i16>) {
        for frame in input.chunks_exact(4) {
            self.sum += i16::from_le_bytes([frame[0], frame[1]]) as i32;
            self.sum += i16::from_le_bytes([frame[2], frame[3]]) as i32;
            self.frames += 1;
            if self.frames == 3 {
                output.push((self.sum / 6) as i16);
                self.sum = 0;
                self.frames = 0;
            }
        }
    }
}

fn wav_header(bytes: u32) -> [u8; 44] {
    let mut header = [0; 44];
    header[..4].copy_from_slice(b"RIFF");
    header[4..8].copy_from_slice(&(36 + bytes).to_le_bytes());
    header[8..16].copy_from_slice(b"WAVEfmt ");
    header[16..20].copy_from_slice(&16u32.to_le_bytes());
    header[20..22].copy_from_slice(&1u16.to_le_bytes());
    header[22..24].copy_from_slice(&1u16.to_le_bytes());
    header[24..28].copy_from_slice(&(RATE as u32).to_le_bytes());
    header[28..32].copy_from_slice(&(RATE as u32 * 2).to_le_bytes());
    header[32..34].copy_from_slice(&2u16.to_le_bytes());
    header[34..36].copy_from_slice(&16u16.to_le_bytes());
    header[36..40].copy_from_slice(b"data");
    header[40..44].copy_from_slice(&bytes.to_le_bytes());
    header
}

struct Wav {
    file: BufWriter<File>,
    bytes: u32,
}

impl Wav {
    fn create(path: &Path) -> io::Result<Self> {
        let mut file = BufWriter::new(File::create_new(path)?);
        file.write_all(&wav_header(0))?;
        Ok(Self { file, bytes: 0 })
    }

    fn append(&mut self, samples: &[i16]) -> io::Result<()> {
        let bytes = u32::try_from(samples.len() * 2).map_err(io::Error::other)?;
        let size = self.bytes.checked_add(bytes).filter(|n| *n <= u32::MAX - 36)
            .ok_or_else(|| io::Error::other("WAV recording exceeds RIFF size limit"))?;
        for sample in samples {
            self.file.write_all(&sample.to_le_bytes())?;
        }
        self.bytes = size;
        Ok(())
    }

    fn checkpoint(&mut self) -> io::Result<()> {
        self.file.seek(SeekFrom::Start(0))?;
        self.file.write_all(&wav_header(self.bytes))?;
        self.file.seek(SeekFrom::End(0))?;
        self.file.flush()
    }
}

struct ChunkWriter {
    directory: PathBuf,
    samples: Vec<i16>,
    limit: usize,
    index: u64,
    recording: Option<Wav>,
    emit_chunks: bool,
    frames: u64,
}

impl ChunkWriter {
    fn new(directory: PathBuf, seconds: usize, record: bool, emit_chunks: bool) -> Result<Self> {
        fs::create_dir_all(&directory)?;
        let recording = if record { Some(Wav::create(&directory.join("recording.wav"))?) } else { None };
        Ok(Self { directory, samples: Vec::with_capacity(seconds * RATE), limit: seconds * RATE,
            index: 0, recording, emit_chunks, frames: 0 })
    }

    fn push(&mut self, mut pcm: &[i16]) -> Result<()> {
        self.frames += pcm.len() as u64;
        while !pcm.is_empty() {
            let count = pcm.len().min(self.limit - self.samples.len());
            self.samples.extend_from_slice(&pcm[..count]);
            pcm = &pcm[count..];
            if self.samples.len() == self.limit {
                self.flush()?;
            }
        }
        Ok(())
    }

    fn flush(&mut self) -> Result<()> {
        if self.samples.is_empty() { return Ok(()); }
        if let Some(recording) = &mut self.recording {
            recording.append(&self.samples)?;
            recording.checkpoint()?;
        }
        if self.emit_chunks {
            let path = self.directory.join(format!("chunk-{:08}.wav", self.index));
            let temporary = path.with_extension("part");
            let mut wav = Wav::create(&temporary)?;
            wav.append(&self.samples)?;
            wav.checkpoint()?;
            drop(wav);
            fs::rename(temporary, path)?;
        }
        self.index += 1;
        self.samples.clear();
        Ok(())
    }
}

#[cfg(windows)]
fn capture(pid: u32, chunks: &mut ChunkWriter, stop: &AtomicBool) -> Result<()> {
    use wasapi::{initialize_mta, AudioClient, Direction, SampleType, StreamMode, WaveFormat};
    initialize_mta().ok()?;
    let mut client = AudioClient::new_application_loopback_client(pid, true)?;
    let format = WaveFormat::new(16, 16, SampleType::Int, 48_000, 2, None);
    client.initialize_client(&format, Direction::Capture,
        StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 200_000 }, None)?;
    let event = client.set_get_eventhandle()?;
    let capture = client.get_audiocaptureclient()?;
    client.start_stream()?;
    let start = Instant::now();
    let stamp = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis();
    fs::write(chunks.directory.join("started.part"), stamp.to_string())?;
    fs::rename(chunks.directory.join("started.part"), chunks.directory.join("started"))?;
    let mut converter = PcmConverter::default();
    let mut packet = Vec::new();
    let mut pcm = Vec::new();
    let result = (|| -> Result<()> {
        loop {
            while let Some(frames) = capture.get_next_packet_size()? {
                if frames == 0 { break; }
                packet.resize(frames as usize * 4, 0);
                let (read, _) = capture.read_from_device(&mut packet)?;
                pcm.clear();
                converter.convert(&packet[..read as usize * 4], &mut pcm);
                chunks.push(&pcm)?;
            }
            if stop.load(Ordering::Acquire) { break; }
            // WASAPI supplies silent packets for silent process loopback. If
            // there is a prolonged missing packet, fail instead of inventing
            // speech/timing or silently opening the default loopback device.
            if start.elapsed().as_secs_f64() - chunks.frames as f64 / RATE as f64 > 5.0 {
                return Err("Process audio stopped delivering PCM packets".into());
            }
            let _ = event.wait_for_event(100);
        }
        Ok(())
    })();
    let stopped = client.stop_stream();
    let flushed = chunks.flush();
    result?;
    stopped?;
    flushed
}

#[cfg(not(windows))]
fn capture(_pid: u32, _chunks: &mut ChunkWriter, _stop: &AtomicBool) -> Result<()> {
    Err("Process loopback capture requires Windows build 20348 or later".into())
}

fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    if args.len() != 6 {
        return Err("Usage: app-audio-capture PID CHUNK_SECONDS DIRECTORY RECORD(0|1) TRANSCRIBE(0|1)".into());
    }
    let pid: u32 = args[1].parse()?;
    let seconds: usize = args[2].parse()?;
    if pid == 0 || !(1..=600).contains(&seconds) || !["0", "1"].contains(&args[4].as_str())
        || !["0", "1"].contains(&args[5].as_str()) || (args[4] == "0" && args[5] == "0") {
        return Err("Invalid capture options".into());
    }
    let stop = Arc::new(AtomicBool::new(false));
    let input_stop = stop.clone();
    std::thread::spawn(move || {
        let _ = io::stdin().read(&mut [0u8]);
        input_stop.store(true, Ordering::Release);
    });
    let mut chunks = ChunkWriter::new(PathBuf::from(&args[3]), seconds, args[4] == "1", args[5] == "1")?;
    capture(pid, &mut chunks, &stop)
}

fn main() {
    if let Err(error) = run() {
        eprintln!("Application audio capture failed: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_across_packets_and_keeps_stereo_average() {
        let mut converter = PcmConverter::default();
        let mut samples = Vec::new();
        let frames = [300i16, 900, 300, 900, 300, 900];
        let source: Vec<_> = frames.iter().flat_map(|n| n.to_le_bytes()).collect();
        converter.convert(&source[..4], &mut samples);
        assert!(samples.is_empty());
        converter.convert(&source[4..], &mut samples);
        assert_eq!(samples, [600]);
    }

    #[test]
    fn writes_full_and_final_partial_wav() {
        let path = std::env::temp_dir().join(format!("app-capture-{}", std::process::id()));
        fs::create_dir(&path).unwrap();
        let mut writer = ChunkWriter::new(path.clone(), 1, true, true).unwrap();
        writer.push(&vec![42; RATE + 17]).unwrap();
        writer.flush().unwrap();
        drop(writer);
        let first = fs::read(path.join("chunk-00000000.wav")).unwrap();
        let last = fs::read(path.join("chunk-00000001.wav")).unwrap();
        let audio = fs::read(path.join("recording.wav")).unwrap();
        assert_eq!(&first[..44], &wav_header((RATE * 2) as u32));
        assert_eq!(&last[..44], &wav_header(34));
        assert_eq!(&audio[44..], [&first[44..], &last[44..]].concat());
        for name in ["chunk-00000000.wav", "chunk-00000001.wav", "recording.wav"] {
            fs::remove_file(path.join(name)).unwrap();
        }
        fs::remove_dir(path).unwrap();
    }
}
