use crate::{native, session::Coordinator, store};
use anyhow::Result;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::Path,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

static ACCESS: Mutex<()> = Mutex::new(());

use native_common::quality::{policy, records, token, Policy};

fn prune(root: &Path, p: &Policy, incoming: u64) {
    let records = records(root);
    let mut size = records
        .iter()
        .map(|(_, _, a)| a.metadata().map(|m| m.len()).unwrap_or(0))
        .sum::<u64>();
    let mut remaining = records.len();
    let now = store::now();
    for (value, meta, audio) in records {
        if value["expires"].as_f64().unwrap_or(0.0) <= now
            || size.saturating_add(incoming) > p.bytes
            || remaining > 199
        {
            let bytes = audio.metadata().map(|m| m.len()).unwrap_or(0);
            if fs::remove_file(&audio).is_ok() {
                let _ = fs::remove_file(meta);
                size = size.saturating_sub(bytes);
                remaining = remaining.saturating_sub(1);
            }
        }
    }
}

pub fn retain(data: &Path, audio: &Path, run_id: &str, offset: f64, backend: &str) -> Result<()> {
    let p = policy(data);
    if !p.retain {
        return Ok(());
    }
    let duration = native::wav_duration(audio)?;
    let size = audio.metadata()?.len();
    if duration <= 0.0 || duration > 180.0 || size > p.bytes {
        return Ok(());
    }
    let _lock = ACCESS
        .lock()
        .map_err(|_| anyhow::anyhow!("Quality lock unavailable"))?;
    let root = data.join("quality-audio");
    fs::create_dir_all(&root)?;
    if fs::symlink_metadata(&root)?.file_type().is_symlink() {
        return Ok(());
    }
    prune(&root, &p, size);
    let id = uuid::Uuid::new_v4().simple().to_string();
    let dest = root.join(format!("{id}.wav"));
    let bytes = fs::read(audio)?;
    native::atomic_write(&dest, &bytes)?;
    let at = store::now();
    let record = json!({"version":1,"id":id,"run_id":run_id,"offset":offset,"duration":duration,"created_at":at,"expires":at+p.age,"sha256":hex::encode(Sha256::digest(&bytes)),"asr_backend":backend});
    if let Err(error) = native::atomic_write(
        &root.join(format!("{id}.json")),
        serde_json::to_vec(&record)?,
    ) {
        let _ = fs::remove_file(dest);
        return Err(error);
    }
    Ok(())
}

pub fn start(coordinator: Arc<Coordinator>) {
    thread::spawn(move || loop {
        if let Err(error) = process(&coordinator) {
            eprintln!("Local audio review unavailable: {error}");
        }
        thread::sleep(Duration::from_secs(2));
    });
}

fn process(coordinator: &Coordinator) -> Result<()> {
    let p = policy(&coordinator.config.data);
    if !p.retain || !p.recheck {
        return Ok(());
    }
    let root = coordinator.config.data.join("quality-audio");
    let requests = root.join("requests");
    if !requests.is_dir() {
        return Ok(());
    }
    let _lock = ACCESS
        .lock()
        .map_err(|_| anyhow::anyhow!("Quality lock unavailable"))?;
    prune(&root, &p, 0);
    let mut paths = fs::read_dir(&requests)?
        .flatten()
        .map(|entry| entry.path())
        .collect::<Vec<_>>();
    paths.sort();
    for path in paths {
        let id = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
        if !token(id)
            || path.extension().and_then(|s| s.to_str()) != Some("json")
            || !fs::symlink_metadata(&path)
                .is_ok_and(|m| m.is_file() && !m.file_type().is_symlink() && m.len() <= 8192)
        {
            continue;
        }
        let result_path = requests.join(format!("{id}.result.json"));
        if result_path.exists() {
            continue;
        }
        let task: Value = match serde_json::from_slice(&fs::read(&path)?) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if task["id"] != id {
            continue;
        }
        let (Some(start), Some(end), Some(expires)) = (
            task["start"].as_f64(),
            task["end"].as_f64(),
            task["expires"].as_f64(),
        ) else {
            continue;
        };
        if ![start, end, expires].iter().all(|n| n.is_finite())
            || end - start <= 0.0
            || end - start > 12.0
        {
            continue;
        }
        let finish = |value: Value| native::atomic_write(&result_path, serde_json::to_vec(&value)?);
        if expires <= store::now() {
            finish(json!({"id":id,"state":"expired"}))?;
            continue;
        }
        let matching = records(&root).into_iter().find(|(r, _, _)| {
            r["id"] == task["clip"]
                && r["run_id"] == task["run_id"]
                && r["expires"].as_f64().unwrap_or(0.0) > store::now()
        });
        let Some((record, _, audio)) = matching else {
            finish(json!({"id":id,"state":"audio_unavailable"}))?;
            continue;
        };
        let offset = record["offset"].as_f64().unwrap_or(0.0);
        let duration = record["duration"].as_f64().unwrap_or(0.0);
        if start < offset || end > offset + duration {
            continue;
        }
        let crop = root.join(format!("{}.review.wav", uuid::Uuid::new_v4().simple()));
        let result = (|| -> Result<Option<Value>> {
            if hex::encode(Sha256::digest(fs::read(&audio)?))
                != record["sha256"].as_str().unwrap_or("")
            {
                return Ok(Some(json!({"id":id,"state":"recheck_failed"})));
            }
            let lo = (start - offset - 2.0).max(0.0);
            let hi = (end - offset + 2.0).min(duration);
            let mut reader = hound::WavReader::open(audio)?;
            let spec = reader.spec();
            reader.seek((lo * spec.sample_rate as f64) as u32)?;
            let mut writer = hound::WavWriter::create(&crop, spec)?;
            for sample in reader
                .samples::<i16>()
                .take(((hi - lo) * spec.sample_rate as f64) as usize)
            {
                writer.write_sample(sample?)?;
            }
            writer.finalize()?;
            let backend = record["asr_backend"]
                .as_str()
                .unwrap_or(&coordinator.config.backend);
            let names = task["names"]
                .as_array()
                .map(|v| {
                    v.iter()
                        .filter_map(Value::as_str)
                        .take(10)
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let Some(text) = coordinator.review(
                &crop,
                backend,
                &names,
                task["run_id"].as_str().unwrap_or(""),
            )?
            else {
                return Ok(None);
            };
            let valid = expires >= store::now() && policy(&coordinator.config.data).recheck;
            Ok(Some(
                json!({"id":id,"run_id":task["run_id"],"state":if valid{"ready"}else{"expired"},"start":offset+lo,"end":offset+hi,"completed_at":store::now(),"audio_sha256":record["sha256"],"text":if valid{text.chars().take(4000).collect::<String>()}else{String::new()}}),
            ))
        })();
        let _ = fs::remove_file(&crop);
        match result {
            Ok(Some(value)) => finish(value)?,
            Ok(None) => return Ok(()),
            Err(_) => finish(json!({"id":id,"state":"recheck_failed"}))?,
        }
        break;
    }
    Ok(())
}
