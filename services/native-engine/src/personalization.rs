//! Versioned, scoped interface for personalization modules.
use crate::{native, session::Coordinator, store};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::{Cursor, Read},
    path::{Path, PathBuf},
    sync::Arc,
    thread,
    time::{Duration, Instant},
};

pub const VERSION: &str = "/api/personalization/v1";
pub const PUBLIC: &str = "transcripts.public.read";
pub const PRIVATE: &str = "transcripts.private.read";
pub const FILES: &str = "transcripts.files.read";
pub const CHAT: &str = "chat.public.read";
pub const AUDIO_CLIPS: &str = "audio.retained.read";
pub const AUDIO_REVIEW: &str = "audio.review.request";
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;

fn hash(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}
fn read_bounded(path: &Path, max: u64) -> Result<Vec<u8>> {
    let mut file = fs::File::open(path)?;
    if file.metadata()?.len() > max {
        anyhow::bail!("Resource too large");
    }
    let mut bytes = Vec::new();
    file.by_ref().take(max + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max {
        anyhow::bail!("Resource too large");
    }
    Ok(bytes)
}

#[derive(Clone)]
pub struct Grant {
    pub module: String,
    pub scopes: HashSet<String>,
}
impl Grant {
    pub fn allows(&self, scope: &str) -> bool {
        self.scopes.contains(scope)
    }
    pub fn visible(&self, run: &Value) -> bool {
        self.allows(if store::private(run) { PRIVATE } else { PUBLIC })
    }
}

pub fn authorize(data: &Path, token: &str) -> Option<Grant> {
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let registry: Value = serde_json::from_slice(
        &read_bounded(&data.join("personalization-access.json"), 65536).ok()?,
    )
    .ok()?;
    if registry["version"] != 1 {
        return None;
    }
    let digest = hash(token.as_bytes());
    let grant = registry["grants"].as_array()?.iter().find(|entry| {
        let Some(expected) = entry["token_hash"].as_str() else {
            return false;
        };
        expected.len() == digest.len()
            && expected
                .bytes()
                .zip(digest.bytes())
                .fold(0u8, |a, (b, c)| a | (b ^ c))
                == 0
    })?;
    let module = grant["module"].as_str()?;
    if module.is_empty()
        || module.len() > 64
        || !module
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return None;
    }
    let stop = Path::new(grant["stop_file"].as_str()?);
    let activation = Path::new(grant["activation_file"].as_str()?);
    if stop.exists()
        || hash(&read_bounded(activation, 8192).ok()?) != grant["activation_hash"].as_str()?
    {
        return None;
    }
    let scopes = grant["scopes"]
        .as_array()?
        .iter()
        .map(|v| v.as_str().map(str::to_owned))
        .collect::<Option<HashSet<_>>>()?;
    if !scopes
        .iter()
        .all(|v| [PUBLIC, PRIVATE, FILES, CHAT, AUDIO_CLIPS, AUDIO_REVIEW].contains(&v.as_str()))
    {
        return None;
    }
    Some(Grant {
        module: module.into(),
        scopes,
    })
}

pub fn capabilities(grant: &Grant, instance: &str) -> Value {
    let mut scopes = grant.scopes.iter().cloned().collect::<Vec<_>>();
    scopes.sort();
    json!({"api_version":1,"module":grant.module,"instance":instance,"permissions":scopes,"read_only":!grant.allows(AUDIO_REVIEW),
        "routes":["/runs","/runs/{id}/transcript","/runs/{id}/public-chat","/automatic-runs","/runs/{id}/audio-clips","/runs/{id}/audio-reviews","/files","/files/{id}/transcript","/events"]})
}

pub fn run_metadata(run: &Value) -> Value {
    let mut value = json!({"id":run["id"],"source_type":run["source_type"],"title":run["title"],"author":run["author"],
        "status":run["status"],"created_at":run["created_at"],"updated_at":run["updated_at"],
        "sequence":run["sequence"],"captured_seconds":run["captured_seconds"],
        "is_live":run["is_live"],"start_from_beginning":run["start_from_beginning"],"has_recovery_gaps":run["has_recovery_gaps"]==true||run["recovery_gaps"].as_array().is_some_and(|g|!g.is_empty())});
    if !store::private(run) {
        value["source_url"] = run["source_url"].clone();
        value["channel_id"] = run["channel_id"].clone();
        value["video_id"] = run["video_id"].clone();
        value["auto_video_id"] = run["auto_video_id"].clone();
        value["checkpoint_updated"] = run["checkpoint_updated"].clone();
        value["checkpoint_intent"] = run["checkpoint_intent"].clone();
    }
    value
}

pub fn runs(coordinator: &Coordinator, grant: &Grant) -> Result<Vec<Value>> {
    if !grant.allows(PUBLIC) && !grant.allows(PRIVATE) {
        return Ok(vec![]);
    }
    // Read just the public contract fields from the durable snapshot catalogue.
    // The UI archive limit must not limit a module's paged historical queries.
    let db = coordinator.store.connection()?;
    let projection = "json_extract(snapshot,'$.id') AS id,
        json_extract(snapshot,'$.source_type') AS source_type,
        json_extract(snapshot,'$.title') AS title,
        json_extract(snapshot,'$.author') AS author,
        json_extract(snapshot,'$.created_at') AS created_at,
        json_extract(snapshot,'$.updated_at') AS updated_at,
        json_extract(snapshot,'$.sequence') AS sequence,
        json_extract(snapshot,'$.captured_seconds') AS captured_seconds,
        json_extract(snapshot,'$.is_live') AS is_live,
        json_extract(snapshot,'$.start_from_beginning') AS start_from_beginning,
        json_extract(snapshot,'$.auto_video_id') AS auto_video_id,
        CASE WHEN json_array_length(snapshot,'$.recovery_gaps')>0 THEN 1 ELSE 0 END AS has_recovery_gaps,
        json_extract(snapshot,'$.source_url') AS source_url,
        json_extract(snapshot,'$.channel_id') AS channel_id,
        json_extract(snapshot,'$.video_id') AS video_id";
    let mut rows=store::rows(&db,&format!("SELECT {projection}, updated AS checkpoint_updated, intent AS checkpoint_intent, CASE WHEN intent IN ('pending','paused','attention') THEN 'interrupted' WHEN intent='stopped' THEN 'stopped' ELSE json_extract(snapshot,'$.status') END AS status FROM live_recovery"),[])?;
    if store::table_exists(&db, "auto_live_jobs")? {
        let seen = rows
            .iter()
            .filter_map(|v| v["id"].as_str().map(str::to_owned))
            .collect::<HashSet<_>>();
        rows.extend(store::rows(&db,&format!("SELECT {projection}, NULL AS checkpoint_updated, NULL AS checkpoint_intent, CASE WHEN state='interrupted' THEN 'interrupted' ELSE json_extract(snapshot,'$.status') END AS status FROM auto_live_jobs WHERE snapshot IS NOT NULL"),[])?.into_iter().filter(|v|v["id"].as_str().is_some_and(|id|!seen.contains(id))));
    }
    rows.retain(|run| run["id"].is_string() && grant.visible(run));
    rows.sort_by(|a, b| {
        b["created_at"]
            .as_str()
            .cmp(&a["created_at"].as_str())
            .then_with(|| a["id"].as_str().cmp(&b["id"].as_str()))
    });
    for row in &mut rows {
        for key in ["is_live", "start_from_beginning", "has_recovery_gaps"] {
            if let Some(n) = row[key].as_i64() {
                row[key] = json!(n != 0);
            }
        }
    }
    Ok(rows.iter().map(run_metadata).collect())
}

pub fn automatic_runs(coordinator: &Coordinator) -> Result<Vec<Value>> {
    let db = coordinator.store.connection()?;
    if !store::table_exists(&db, "auto_live_jobs")? {
        return Ok(vec![]);
    }
    store::rows(&db,"SELECT j.run_id,v.video_id,v.channel_id,j.created_at FROM auto_live_jobs j JOIN auto_live_videos v ON j.video_id=v.video_id WHERE j.run_id IS NOT NULL ORDER BY j.created_at DESC,j.run_id DESC",[])
}

pub fn clips(data: &Path, run: &str) -> Vec<Value> {
    native_common::quality::records(&data.join("quality-audio")).into_iter()
        .filter(|(record,_,_)|record["run_id"]==run&&record["expires"].as_f64().unwrap_or(0.0)>store::now())
        .map(|(record,_,_)|json!({"id":record["id"],"offset":record["offset"],"duration":record["duration"],
            "expires":record["expires"],"sha256":record["sha256"],"asr_backend":record["asr_backend"]})).collect()
}

pub fn clip_bytes(data: &Path, run: &str, id: &str) -> Result<Option<Vec<u8>>> {
    let Some((record, _, audio)) = native_common::quality::records(&data.join("quality-audio"))
        .into_iter()
        .find(|(record, _, _)| {
            record["id"] == id
                && record["run_id"] == run
                && record["expires"].as_f64().unwrap_or(0.0) > store::now()
        })
    else {
        return Ok(None);
    };
    let bytes = read_bounded(&audio, MAX_FILE_BYTES)?;
    if record["sha256"] != hash(&bytes) {
        anyhow::bail!("Retained audio verification failed");
    }
    Ok(Some(bytes))
}

fn review_id(grant: &Grant, run: &str, request: &str) -> Option<String> {
    if request.len() != 32 || !request.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    Some(hash(format!("{}:{run}:{request}", grant.module).as_bytes())[..32].into())
}

pub fn request_review(
    data: &Path,
    grant: &Grant,
    run: &str,
    body: &Value,
) -> Result<Option<Value>> {
    let request = body["request_id"].as_str().context("Invalid request ID")?;
    let id = review_id(grant, run, request).context("Invalid request ID")?;
    let start = body["start"].as_f64().context("Invalid start")?;
    let end = body["end"].as_f64().context("Invalid end")?;
    let deadline = body["deadline"].as_f64().context("Invalid deadline")?;
    let names = body["names"]
        .as_array()
        .context("Invalid hints")?
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|s| s.chars().count() <= 60)
                .map(str::to_owned)
        })
        .collect::<Option<Vec<_>>>()
        .context("Invalid hints")?;
    if names.len() > 10 || !deadline.is_finite() {
        anyhow::bail!("Invalid audio review request");
    }
    let mut task = native_common::quality::request_review(
        data,
        run,
        start,
        end,
        &names,
        &id,
        store::now(),
        deadline,
    )?;
    if let Some(value) = task.as_mut() {
        value["request_id"] = json!(request);
    }
    Ok(task)
}

pub fn review_result(
    data: &Path,
    grant: &Grant,
    run: &str,
    request: &str,
) -> Result<Option<Value>> {
    let id = review_id(grant, run, request).context("Invalid request ID")?;
    let path = data
        .join("quality-audio/requests")
        .join(format!("{id}.json"));
    if !path.is_file() {
        return Ok(None);
    }
    let task: Value = serde_json::from_slice(&read_bounded(&path, 8192)?)?;
    if task["run_id"] != run || task["id"] != id {
        return Ok(None);
    }
    native_common::quality::review_result(data, &task, store::now())
}

pub fn page(items: Vec<Value>, offset: usize, limit: usize) -> Value {
    let total = items.len();
    let slice = items
        .into_iter()
        .skip(offset)
        .take(limit)
        .collect::<Vec<_>>();
    let end = offset.saturating_add(slice.len());
    json!({"items":slice,"total":total,"offset":offset,"next_offset":if end<total {json!(end)} else {Value::Null}})
}

pub fn text_page(
    id: &str,
    text: &str,
    format: &str,
    offset: usize,
    limit: usize,
    expected: Option<&str>,
) -> Option<Value> {
    let revision = hash(text.as_bytes());
    if expected.is_some_and(|value| value != revision) {
        return None;
    }
    let total = text.chars().count();
    let start = offset.min(total);
    let text = text.chars().skip(start).take(limit).collect::<String>();
    let end = start + text.chars().count();
    Some(
        json!({"id":id,"revision":revision,"format":format,"text":text,"total_chars":total,"offset":start,
        "next_offset":if end<total{json!(end)}else{Value::Null}}),
    )
}

fn catalog(data: &Path) -> PathBuf {
    data.join("personalization-files")
}

// Index only an output already created by the file worker. Never duplicate the
// transcript or expose the original source/output path in an API response.
pub fn record_file(data: &Path, source: &Path, outputs: &[String]) -> Result<()> {
    let selected = ["json", "txt", "srt", "vtt", "tsv"].iter().find_map(|ext| {
        outputs
            .iter()
            .find(|file| Path::new(file).extension().and_then(|s| s.to_str()) == Some(ext))
    });
    let Some(selected) = selected else {
        return Ok(());
    };
    let output = fs::canonicalize(selected)?;
    let bytes = read_bounded(&output, MAX_FILE_BYTES)?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let value = json!({"version":1,"id":id,"title":source.file_name().and_then(|s|s.to_str()).unwrap_or(""),
        "created_at":store::utc_now(),"format":output.extension().and_then(|s|s.to_str()).unwrap_or(""),
        "output":output,"hash":hash(&bytes)});
    let directory = catalog(data);
    fs::create_dir_all(&directory)?;
    native::atomic_write(&directory.join(format!("{id}.json")), value.to_string())
}
fn file_record(data: &Path, id: &str) -> Option<Value> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let record: Value = serde_json::from_slice(
        &read_bounded(&catalog(data).join(format!("{id}.json")), 8192).ok()?,
    )
    .ok()?;
    (record["version"] == 1 && record["id"] == id).then_some(record)
}
pub fn files(data: &Path) -> Vec<Value> {
    let mut result = Vec::new();
    if let Ok(entries) = fs::read_dir(catalog(data)) {
        for entry in entries.flatten() {
            if !entry
                .file_type()
                .is_ok_and(|kind| kind.is_file() && !kind.is_symlink())
            {
                continue;
            }
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let Some(id) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if let Some(record) = file_record(data, id) {
                result.push(json!({"id":record["id"],"title":record["title"],"created_at":record["created_at"],"format":record["format"]}));
            }
        }
    }
    result.sort_by(|a, b| b["created_at"].as_str().cmp(&a["created_at"].as_str()));
    result
}
pub fn file_text(data: &Path, id: &str) -> Result<Option<(String, String)>> {
    let Some(record) = file_record(data, id) else {
        return Ok(None);
    };
    let path = Path::new(record["output"].as_str().context("Invalid file record")?);
    let bytes = read_bounded(path, MAX_FILE_BYTES)?;
    if record["hash"] != hash(&bytes) {
        anyhow::bail!("Export changed since it was indexed");
    }
    let raw = String::from_utf8(bytes)?;
    let format = record["format"].as_str().context("Invalid file format")?;
    let (text, format) = match format {
        "json" => {
            let json: Value = serde_json::from_str(&raw)?;
            (
                json["text"]
                    .as_str()
                    .context("Invalid JSON transcript")?
                    .to_owned(),
                "text",
            )
        }
        "txt" => (
            raw.split_once("\n## Full text\n\n")
                .and_then(|(_, body)| {
                    body.rsplit_once("\n\n## Segments\n\n")
                        .map(|(text, _)| text.to_owned())
                })
                .context("Invalid text transcript")?,
            "text",
        ),
        "srt" | "vtt" | "tsv" => (raw, format),
        _ => anyhow::bail!("Unsupported file format"),
    };
    Ok(Some((text, format.into())))
}

pub struct EventReader {
    coordinator: Arc<Coordinator>,
    token: String,
    previous: HashMap<String, String>,
    initial: bool,
    buffer: Cursor<Vec<u8>>,
    heartbeat: Instant,
}
impl EventReader {
    pub fn new(coordinator: Arc<Coordinator>, token: String) -> Self {
        Self {
            coordinator,
            token,
            previous: HashMap::new(),
            initial: true,
            buffer: Cursor::new(Vec::new()),
            heartbeat: Instant::now(),
        }
    }
}
impl Read for EventReader {
    fn read(&mut self, target: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let Some(grant) = authorize(&self.coordinator.config.data, &self.token) else {
                return Ok(0);
            };
            let read = self.buffer.read(target)?;
            if read > 0 || target.is_empty() {
                return Ok(read);
            }
            let mut items = runs(&self.coordinator, &grant).map_err(std::io::Error::other)?;
            // Keep the stream bounded. Older archives remain available via /runs.
            let mut recent = 0;
            items.retain(|run| {
                if store::active(run) {
                    true
                } else {
                    recent += 1;
                    recent <= 100
                }
            });
            let instance = &self.coordinator.store.owner;
            let mut messages = String::new();
            if self.initial {
                self.initial = false;
                messages = format!(
                    "event: snapshot\ndata: {}\n\n",
                    json!({"type":"snapshot","instance":instance,"runs":items})
                );
            } else {
                for item in &items {
                    let id = item["id"].as_str().unwrap_or("");
                    let revision = hash(item.to_string().as_bytes());
                    if self.previous.get(id) != Some(&revision) {
                        messages.push_str(&format!(
                            "event: run\ndata: {}\n\n",
                            json!({"type":"run","instance":instance,"run":item})
                        ));
                    }
                }
            }
            self.previous = items
                .iter()
                .filter_map(|r| {
                    Some((r["id"].as_str()?.to_owned(), hash(r.to_string().as_bytes())))
                })
                .collect();
            if messages.is_empty() && self.heartbeat.elapsed() >= Duration::from_secs(10) {
                messages = ": keep-alive\n\n".into();
            }
            if messages.is_empty() {
                thread::sleep(Duration::from_millis(500));
            } else {
                self.heartbeat = Instant::now();
                self.buffer = Cursor::new(messages.into_bytes());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grants_are_scoped_and_revoked_by_stopping_or_changing_permissions() -> Result<()> {
        let data =
            std::env::temp_dir().join(format!("personalization-api-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&data)?;
        let token = "a".repeat(64);
        let activation = data.join("enabled");
        let stop = data.join("stop");
        fs::write(&activation, "approved")?;
        fs::write(
            data.join("personalization-access.json"),
            json!({"version":1,"grants":[{
                "module":"test-module","token_hash":hash(token.as_bytes()),"scopes":[PUBLIC],
                "activation_file":activation,"activation_hash":hash(b"approved"),"stop_file":stop
            }]})
            .to_string(),
        )?;
        let grant = authorize(&data, &token).context("grant not accepted")?;
        assert!(grant.visible(&json!({"source_type":"youtube"})));
        assert!(!grant.visible(&json!({"source_type":"windows_app"})));
        assert!(!grant.allows(FILES));
        assert!(authorize(&data, &"b".repeat(64)).is_none());
        fs::write(&stop, "")?;
        assert!(authorize(&data, &token).is_none());
        fs::remove_file(&stop)?;
        fs::write(&activation, "changed")?;
        assert!(authorize(&data, &token).is_none());
        Ok(())
    }

    #[test]
    fn pages_are_unicode_safe_and_detect_changed_transcripts() {
        let first = text_page("test", "한글🙂문장", "text", 0, 3, None).unwrap();
        assert_eq!(first["text"], "한글🙂");
        assert_eq!(first["next_offset"], 3);
        let revision = first["revision"].as_str().unwrap();
        let last = text_page("test", "한글🙂문장", "text", 3, 10, Some(revision)).unwrap();
        assert_eq!(last["text"], "문장");
        assert!(last["next_offset"].is_null());
        assert!(text_page("test", "한글🙂변경", "text", 3, 10, Some(revision)).is_none());
    }

    #[test]
    fn completed_file_index_reads_export_and_removes_private_path_metadata() -> Result<()> {
        let data =
            std::env::temp_dir().join(format!("personalization-files-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&data)?;
        let output = data.join("sample.json");
        fs::write(
            &output,
            json!({"source":"private-origin-path","text":"합성 파일 전사","segments":[]})
                .to_string(),
        )?;
        record_file(
            &data,
            Path::new("sample.wav"),
            &[output.to_string_lossy().into_owned()],
        )?;
        let list = files(&data);
        assert_eq!(list.len(), 1);
        assert!(list[0].get("output").is_none());
        let id = list[0]["id"].as_str().unwrap();
        assert_eq!(
            file_text(&data, id)?,
            Some(("합성 파일 전사".into(), "text".into()))
        );
        fs::write(&output, json!({"text":"changed"}).to_string())?;
        assert!(file_text(&data, id).is_err());
        Ok(())
    }
}
