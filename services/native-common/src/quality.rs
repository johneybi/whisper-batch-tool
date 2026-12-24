use crate::native;
use anyhow::Result;
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub fn token(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|c| c.is_ascii_hexdigit())
}

pub struct Policy {
    pub retain: bool,
    pub recheck: bool,
    pub age: f64,
    pub bytes: u64,
}
pub fn policy(data: &Path) -> Policy {
    let raw = fs::read(data.join("asr-quality.json")).unwrap_or_default();
    let value: Value = if raw.len() <= 8192 {
        serde_json::from_slice(&raw).unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    let valid = value["version"] == 1
        && value["names"].as_array().is_none_or(|names| {
            names.len() <= 30
                && names
                    .iter()
                    .all(|v| v.as_str().is_some_and(|s| s.chars().count() <= 60))
        });
    Policy {
        retain: valid && value["retain_audio"] == true,
        recheck: valid && value["recheck_enabled"] == true,
        age: value["audio_seconds"]
            .as_f64()
            .unwrap_or(300.0)
            .clamp(60.0, 900.0),
        bytes: value["audio_max_bytes"]
            .as_u64()
            .unwrap_or(64 * 1024 * 1024)
            .clamp(1024 * 1024, 128 * 1024 * 1024),
    }
}

pub fn records(root: &Path) -> Vec<(Value, PathBuf, PathBuf)> {
    let mut result = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let path = entry.path();
            let id = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            if path.extension().and_then(|s| s.to_str()) != Some("json")
                || !token(id)
                || entry.file_type().is_ok_and(|t| t.is_symlink())
                || !entry.metadata().is_ok_and(|m| m.len() <= 8192)
            {
                continue;
            }
            let Ok(value) = serde_json::from_slice::<Value>(&fs::read(&path).unwrap_or_default())
            else {
                continue;
            };
            let audio = root.join(format!("{id}.wav"));
            if value["id"] != id
                || value["version"] != 1
                || !fs::symlink_metadata(&audio)
                    .is_ok_and(|m| m.is_file() && !m.file_type().is_symlink())
            {
                continue;
            }
            if ["created_at", "expires", "offset", "duration"]
                .iter()
                .any(|k| value[*k].as_f64().is_none_or(|n| !n.is_finite()))
            {
                continue;
            }
            result.push((value, path, audio));
        }
    }
    result.sort_by(|a, b| {
        a.0["created_at"]
            .as_f64()
            .unwrap_or(0.0)
            .total_cmp(&b.0["created_at"].as_f64().unwrap_or(0.0))
    });
    result
}

pub fn request_review(
    data: &Path,
    run: &str,
    start: f64,
    end: f64,
    names: &[String],
    id: &str,
    now: f64,
    deadline: f64,
) -> Result<Option<Value>> {
    let p = policy(data);
    let root = data.join("quality-audio");
    if !p.retain
        || !p.recheck
        || !token(id)
        || !start.is_finite()
        || !end.is_finite()
        || start < 0.0
        || end <= start
        || end - start > 12.0
        || deadline <= now
        || fs::symlink_metadata(&root).is_ok_and(|m| m.file_type().is_symlink())
    {
        return Ok(None);
    }
    let choices = records(&root)
        .into_iter()
        .filter(|(r, _, _)| {
            r["run_id"] == run
                && r["expires"].as_f64().unwrap_or(0.0) > now
                && r["offset"].as_f64().is_some_and(|offset| {
                    offset <= start && offset + r["duration"].as_f64().unwrap_or(0.0) >= end
                })
        })
        .collect::<Vec<_>>();
    if choices.len() != 1 {
        return Ok(None);
    }
    let directory = root.join("requests");
    fs::create_dir_all(&directory)?;
    if fs::symlink_metadata(&directory)?.file_type().is_symlink() {
        return Ok(None);
    }
    let path = directory.join(format!("{id}.json"));
    if path.is_file() {
        let value: Value = serde_json::from_slice(&fs::read(&path)?)?;
        if value["id"] == id
            && value["run_id"] == run
            && value["start"].as_f64() == Some(start)
            && value["end"].as_f64() == Some(end)
        {
            return Ok(Some(value));
        }
        return Ok(None);
    }
    let pending = fs::read_dir(&directory)?
        .filter_map(std::result::Result::ok)
        .filter(|e| {
            e.path()
                .file_stem()
                .and_then(|v| v.to_str())
                .is_some_and(token)
                && !directory
                    .join(format!(
                        "{}.result.json",
                        e.path().file_stem().unwrap().to_string_lossy()
                    ))
                    .exists()
        })
        .count();
    if pending >= 4 {
        return Ok(None);
    }
    let record = &choices[0].0;
    let task = json!({"version":1,"id":id,"clip":record["id"],"run_id":run,"start":start,"end":end,"names":names.iter().take(10).filter(|v|v.chars().count()<=60).collect::<Vec<_>>(),"created_at":now,"expires":deadline.min(now+45.0),"audio_sha256":record["sha256"]});
    native::atomic_write(&path, serde_json::to_vec(&task)?)?;
    Ok(Some(task))
}

pub fn review_result(data: &Path, task: &Value, now: f64) -> Result<Option<Value>> {
    let id = task["id"].as_str().unwrap_or("");
    if !token(id) {
        return Ok(None);
    }
    let path = data
        .join("quality-audio/requests")
        .join(format!("{id}.result.json"));
    if !fs::symlink_metadata(&path)
        .is_ok_and(|m| m.is_file() && !m.file_type().is_symlink() && m.len() <= 16384)
    {
        return Ok(None);
    }
    let value: Value = serde_json::from_slice(&fs::read(path)?)?;
    if value["id"] != id {
        return Ok(None);
    }
    if value["state"] != "ready" {
        return Ok(Some(value));
    }
    let valid = value["run_id"] == task["run_id"]
        && value["audio_sha256"] == task["audio_sha256"]
        && value["completed_at"].as_f64().is_some_and(|at| {
            at >= task["created_at"].as_f64().unwrap_or(f64::INFINITY)
                && at <= task["expires"].as_f64().unwrap_or(0.0)
                && at <= now
        })
        && value["start"]
            .as_f64()
            .is_some_and(|v| v <= task["start"].as_f64().unwrap_or(-1.0))
        && value["end"]
            .as_f64()
            .is_some_and(|v| v >= task["end"].as_f64().unwrap_or(f64::INFINITY))
        && value["text"]
            .as_str()
            .is_some_and(|v| !v.trim().is_empty() && v.chars().count() <= 4000)
        && policy(data).recheck;
    Ok(Some(if valid {
        value
    } else {
        json!({"id":id,"state":"invalid_review_proof"})
    }))
}
