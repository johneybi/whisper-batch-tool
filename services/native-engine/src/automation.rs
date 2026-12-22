use crate::{
    native::{command, ManagedChild},
    store::{self, row, rows, Store},
};
use anyhow::{bail, Context, Result};
use hmac::{Hmac, Mac};
use quick_xml::{events::Event, Reader};
use regex::Regex;
use rusqlite::{params, TransactionBehavior};
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    io::{Read, Write},
    process::Stdio,
    sync::{Arc, Mutex},
    thread,
    time::Duration,
};

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS websub_channels(channel_id TEXT PRIMARY KEY,topic TEXT NOT NULL,callback_url TEXT NOT NULL,callback_id TEXT NOT NULL UNIQUE,secret TEXT NOT NULL,enabled INTEGER NOT NULL,status TEXT NOT NULL,pending_mode TEXT,pending_until REAL,pending_revision INTEGER NOT NULL DEFAULT 0,lease_expires_at REAL,renew_at REAL,next_attempt_at REAL NOT NULL,last_error TEXT,created_at REAL NOT NULL,updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS websub_deliveries(channel_id TEXT NOT NULL,body_sha256 TEXT NOT NULL,received_at REAL NOT NULL,PRIMARY KEY(channel_id,body_sha256));
CREATE TABLE IF NOT EXISTS websub_videos(channel_id TEXT NOT NULL,video_id TEXT NOT NULL,title TEXT,published_at TEXT,updated_at TEXT,state TEXT NOT NULL,first_seen_at REAL NOT NULL,last_seen_at REAL NOT NULL,PRIMARY KEY(channel_id,video_id));
CREATE INDEX IF NOT EXISTS websub_channels_due ON websub_channels(next_attempt_at,channel_id);
CREATE INDEX IF NOT EXISTS websub_videos_seen ON websub_videos(last_seen_at DESC,channel_id,video_id);
CREATE TABLE IF NOT EXISTS auto_live_videos(video_id TEXT PRIMARY KEY,channel_id TEXT NOT NULL,title TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'new',discovery_seen_at REAL NOT NULL,deadline REAL NOT NULL,next_check_at REAL NOT NULL,checked_at REAL,check_count INTEGER NOT NULL DEFAULT 0,scheduled_start_at REAL,actual_start_at REAL,actual_end_at REAL,last_error TEXT);
CREATE TABLE IF NOT EXISTS auto_live_jobs(video_id TEXT PRIMARY KEY,state TEXT NOT NULL,run_id TEXT UNIQUE,session_id TEXT,created_at REAL NOT NULL,updated_at REAL NOT NULL,snapshot TEXT);
CREATE TABLE IF NOT EXISTS auto_live_control(id INTEGER PRIMARY KEY,next_api_at REAL NOT NULL,last_error TEXT);
INSERT OR IGNORE INTO auto_live_control VALUES(1,0,NULL);
CREATE TABLE IF NOT EXISTS auto_live_observations(video_id TEXT NOT NULL,state TEXT NOT NULL,observed_at REAL NOT NULL,PRIMARY KEY(video_id,state));
CREATE INDEX IF NOT EXISTS auto_live_due ON auto_live_videos(next_check_at);";

fn valid_channel(id: &str) -> bool {
    Regex::new(r"^UC[A-Za-z0-9_-]{22}$").unwrap().is_match(id)
}
fn valid_video(id: &str) -> bool {
    Regex::new(r"^[A-Za-z0-9_-]{11}$").unwrap().is_match(id)
}

fn public_base(input: &str) -> Result<String> {
    if input.is_empty() {
        return Ok(String::new());
    }
    if input.len() > 1500
        || input
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        bail!("공개 콜백 주소는 올바른 HTTPS 주소여야 합니다.");
    }
    let url = url::Url::parse(input)?;
    if url.scheme() != "https"
        || url.host_str().is_none()
        || ["localhost", "127.0.0.1", "[::1]"].contains(&url.host_str().unwrap_or(""))
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        bail!("공개 HTTPS 콜백 주소를 확인해주세요.");
    }
    Ok(input.trim_end_matches('/').to_owned())
}

fn public_channel(mut channel: Value) -> Value {
    if let Some(data) = channel.as_object_mut() {
        for field in [
            "topic",
            "callback_url",
            "callback_id",
            "secret",
            "pending_revision",
        ] {
            data.remove(field);
        }
    }
    channel["enabled"] = json!(channel["enabled"].as_i64() == Some(1));
    channel
}

#[derive(Clone)]
struct Settings {
    enabled: bool,
    base: String,
    key: String,
    revision: u64,
}

pub struct Automation {
    pub store: Store,
    settings: Mutex<Settings>,
    pub management: bool,
}

impl Automation {
    fn initialize_schema(store: &Store) -> Result<()> {
        let db = store.connection()?;
        db.execute_batch(SCHEMA)?;
        // Databases from the old gateway may predate pending revisions.
        let columns = rows(&db, "PRAGMA table_info(websub_channels)", [])?;
        if !columns.iter().any(|v| v["name"] == "pending_revision") {
            db.execute("ALTER TABLE websub_channels ADD COLUMN pending_revision INTEGER NOT NULL DEFAULT 0",[])?;
        }
        Ok(())
    }

    pub fn callback_receiver(store: Store) -> Result<Arc<Self>> {
        Self::initialize_schema(&store)?;
        Ok(Arc::new(Self {
            store,
            settings: Mutex::new(Settings {
                enabled: false,
                base: String::new(),
                key: String::new(),
                revision: 0,
            }),
            management: false,
        }))
    }

    pub fn new(store: Store, management: bool) -> Result<Arc<Self>> {
        Self::initialize_schema(&store)?;
        let db = store.connection()?;
        db.execute("UPDATE auto_live_jobs SET state='interrupted',updated_at=? WHERE state IN ('starting','running')",[store::now()])?;
        let auto = Arc::new(Self {
            store,
            settings: Mutex::new(Settings {
                enabled: std::env::var("WHISPER_AUTO_TRANSCRIBE")
                    .is_ok_and(|v| v == "1" || v == "true"),
                base: public_base(&std::env::var("WEBSUB_PUBLIC_BASE_URL").unwrap_or_default())?,
                key: std::env::var("YOUTUBE_API_KEY").unwrap_or_default(),
                revision: 0,
            }),
            management,
        });
        let worker = auto.clone();
        thread::spawn(move || loop {
            if let Err(error) = worker.tick() {
                eprintln!("Native channel tracking unavailable: {error}");
            }
            thread::sleep(Duration::from_secs(5));
        });
        Ok(auto)
    }
    fn ready(&self, settings: &Settings) -> bool {
        settings.enabled && !settings.key.is_empty() && !settings.base.is_empty() && self.management
    }
    pub fn status(&self) -> Result<Value> {
        let settings = self.settings.lock().unwrap().clone();
        let channels = self.channels()?;
        let enabled = channels.iter().filter(|v| v["enabled"] == true).count();
        let active = channels.iter().any(|v| {
            v["enabled"] == true && v["lease_expires_at"].as_f64().unwrap_or(0.0) > store::now()
        });
        let mut reasons = Vec::new();
        for (missing, code, message) in [
            (!settings.enabled, "disabled", "자동 전사가 꺼져 있습니다."),
            (
                settings.key.is_empty(),
                "api_key",
                "YouTube API 키를 입력해주세요.",
            ),
            (
                settings.base.is_empty(),
                "callback",
                "공개 콜백 주소를 설정해주세요.",
            ),
            (
                !self.management,
                "management",
                "앱과 엔진을 함께 다시 시작해주세요.",
            ),
            (enabled == 0, "channel", "감지할 채널을 등록해주세요."),
            (
                enabled > 0 && !active,
                "subscription",
                "채널 구독 확인을 기다리고 있습니다.",
            ),
        ] {
            if missing {
                reasons.push(json!({"code":code,"message":message}));
            }
        }
        let control = row(
            &self.store.connection()?,
            "SELECT next_api_at,last_error FROM auto_live_control WHERE id=1",
            [],
        )?;
        Ok(
            json!({"enabled":settings.enabled,"ready":self.ready(&settings)&&active,"execution_ready":self.ready(&settings),"callback_configured":!settings.base.is_empty(),"public_base_url":settings.base,"api_key_configured":!settings.key.is_empty(),"management_configured":self.management,"blocking_reasons":reasons,"next_api_at":control["next_api_at"],"last_error":control["last_error"]}),
        )
    }
    pub fn configure(&self, body: &Value) -> Result<Value> {
        let enabled = body["enabled"]
            .as_bool()
            .context("Enabled must be boolean")?;
        let base = public_base(
            body["public_base_url"]
                .as_str()
                .context("Missing callback URL")?,
        )?;
        let mut settings = self.settings.lock().unwrap();
        let key = body["api_key"].as_str().unwrap_or(&settings.key).to_owned();
        if !key.is_empty()
            && !Regex::new(r"^[A-Za-z0-9_-]{20,512}$")
                .unwrap()
                .is_match(&key)
        {
            bail!("YouTube API 키 형식을 확인해주세요.");
        }
        if base != settings.base {
            for current in rows(
                &self.store.connection()?,
                "SELECT channel_id,callback_url,callback_id FROM websub_channels",
                [],
            )? {
                let expected = format!(
                    "{base}/websub/callback/{}/{}",
                    current["channel_id"].as_str().unwrap_or(""),
                    current["callback_id"].as_str().unwrap_or("")
                );
                if current["callback_url"] != expected {
                    bail!("등록된 채널의 콜백 주소를 변경할 수 없습니다.");
                }
            }
        }
        let rev = settings.revision + 1;
        *settings = Settings {
            enabled,
            base,
            key,
            revision: rev,
        };
        drop(settings);
        self.status()
    }
    pub fn channels(&self) -> Result<Vec<Value>> {
        Ok(rows(
            &self.store.connection()?,
            "SELECT * FROM websub_channels ORDER BY channel_id",
            [],
        )?
        .into_iter()
        .map(public_channel)
        .collect())
    }
    pub fn register(&self, channel: &str) -> Result<Value> {
        if !valid_channel(channel) {
            bail!("A canonical YouTube channel ID is required.");
        }
        let settings = self.settings.lock().unwrap().clone();
        if settings.base.is_empty() {
            bail!("WebSub public HTTPS base URL is not configured.");
        }
        let mut db = self.store.connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let n = store::now();
        let callback =
            uuid::Uuid::new_v4().simple().to_string() + &uuid::Uuid::new_v4().simple().to_string();
        let secret =
            uuid::Uuid::new_v4().simple().to_string() + &uuid::Uuid::new_v4().simple().to_string();
        tx.execute("INSERT OR IGNORE INTO websub_channels(channel_id,topic,callback_url,callback_id,secret,enabled,status,next_attempt_at,created_at,updated_at) VALUES(?,?,?,?,?,1,'idle',?,?,?)",params![channel,format!("https://www.youtube.com/xml/feeds/videos.xml?channel_id={channel}"),format!("{}/websub/callback/{channel}/{callback}",settings.base),callback,secret,n,n,n])?;
        let current = row(
            &tx,
            "SELECT * FROM websub_channels WHERE channel_id=?",
            [channel],
        )?;
        if current["callback_url"]
            != format!(
                "{}/websub/callback/{}/{}",
                settings.base,
                channel,
                current["callback_id"].as_str().unwrap_or("")
            )
        {
            bail!("Saved callback base URL differs");
        }
        tx.execute("UPDATE websub_channels SET enabled=1,status=CASE WHEN status='active' THEN status ELSE 'idle' END,pending_mode=NULL,pending_until=NULL,next_attempt_at=?,updated_at=? WHERE channel_id=?",params![n,n,channel])?;
        tx.commit()?;
        Ok(public_channel(row(
            &db,
            "SELECT * FROM websub_channels WHERE channel_id=?",
            [channel],
        )?))
    }
    pub fn disable(&self, channel: &str) -> Result<Value> {
        if !valid_channel(channel) {
            bail!("Invalid channel ID");
        }
        let db = self.store.connection()?;
        let n = store::now();
        if db.execute("UPDATE websub_channels SET enabled=0,pending_mode=NULL,pending_until=NULL,lease_expires_at=NULL,renew_at=NULL,status='idle',next_attempt_at=?,updated_at=? WHERE channel_id=?",params![n,n,channel])?==0{bail!("Channel not found");}
        Ok(public_channel(row(
            &db,
            "SELECT * FROM websub_channels WHERE channel_id=?",
            [channel],
        )?))
    }
    fn callback(&self, channel: &str, callback: &str) -> Result<Value> {
        if !valid_channel(channel) {
            bail!("Callback not found");
        }
        let current = row(
            &self.store.connection()?,
            "SELECT * FROM websub_channels WHERE channel_id=?",
            [channel],
        )?;
        if !constant_equal(
            current["callback_id"].as_str().unwrap_or("").as_bytes(),
            callback.as_bytes(),
        ) {
            bail!("Callback not found");
        }
        Ok(current)
    }
    pub fn challenge(
        &self,
        channel: &str,
        callback: &str,
        query: &HashMap<String, String>,
    ) -> Result<Option<String>> {
        let current = self.callback(channel, callback)?;
        let mode = query.get("hub.mode").map(String::as_str).unwrap_or("");
        let now = store::now();
        if query.get("hub.topic").map(String::as_str) != current["topic"].as_str()
            || current["pending_until"].as_f64().unwrap_or(0.0) <= now
        {
            bail!("No matching subscription intent");
        }
        let db = self.store.connection()?;
        let revision = current["pending_revision"].as_i64().unwrap_or(0);
        if mode == "denied" {
            db.execute("UPDATE websub_channels SET status='error',pending_mode=NULL,pending_until=NULL,last_error='Subscription denied',next_attempt_at=?,updated_at=? WHERE channel_id=? AND pending_revision=?",params![now+60.0,now,channel,revision])?;
            return Ok(None);
        }
        if current["pending_mode"].as_str() != Some(mode)
            || !["subscribe", "unsubscribe"].contains(&mode)
        {
            bail!("No matching subscription intent");
        }
        let value = query
            .get("hub.challenge")
            .filter(|s| !s.is_empty() && s.len() <= 4096)
            .context("Missing challenge")?
            .clone();
        let lease = if mode == "subscribe" {
            let lease = query
                .get("hub.lease_seconds")
                .context("Missing lease")?
                .parse::<u64>()?;
            if lease == 0 || lease > 31 * 86400 {
                bail!("Invalid lease");
            }
            Some(lease as f64)
        } else {
            None
        };
        if db.execute("UPDATE websub_channels SET status=?,pending_mode=NULL,pending_until=NULL,lease_expires_at=?,renew_at=?,next_attempt_at=?,last_error=NULL,updated_at=? WHERE channel_id=? AND callback_id=? AND pending_revision=? AND pending_mode=? AND pending_until>?",params![if mode=="subscribe"{"active"}else{"disabled"},lease.map(|x|now+x),lease.map(|x|now+x*0.8),lease.map(|x|now+x*0.8).unwrap_or(now+86400.0),now,channel,callback,revision,mode,now])?!=1{bail!("No matching subscription intent");}
        Ok(Some(value))
    }
    pub fn deliver(
        &self,
        channel: &str,
        callback: &str,
        signature: &str,
        body: &[u8],
    ) -> Result<()> {
        let current = self.callback(channel, callback)?;
        let now = store::now();
        if body.len() > 1024 * 1024
            || current["enabled"] != 1
            || current["lease_expires_at"].as_f64().unwrap_or(0.0) <= now
        {
            bail!("Inactive or oversized WebSub delivery");
        }
        let secret = current["secret"].as_str().unwrap_or("").as_bytes();
        let valid = if let Some(sig) = signature.strip_prefix("sha1=") {
            let mut mac = Hmac::<Sha1>::new_from_slice(secret)?;
            mac.update(body);
            hex::decode(sig).is_ok_and(|v| mac.verify_slice(&v).is_ok())
        } else if let Some(sig) = signature.strip_prefix("sha256=") {
            let mut mac = Hmac::<Sha256>::new_from_slice(secret)?;
            mac.update(body);
            hex::decode(sig).is_ok_and(|v| mac.verify_slice(&v).is_ok())
        } else {
            false
        };
        if !valid {
            bail!("Invalid WebSub signature");
        }
        let events = parse_feed(body, channel)?;
        let mut db = self.store.connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let digest = hex::encode(Sha256::digest(body));
        if tx.execute("INSERT OR IGNORE INTO websub_deliveries(channel_id,body_sha256,received_at) VALUES(?,?,?)",params![channel,digest,now])?==0{return Ok(());}
        for event in events {
            tx.execute("INSERT INTO websub_videos(channel_id,video_id,title,published_at,updated_at,state,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,'discovered',?,?) ON CONFLICT(channel_id,video_id) DO UPDATE SET title=COALESCE(excluded.title,title),updated_at=COALESCE(excluded.updated_at,updated_at),last_seen_at=excluded.last_seen_at",params![channel,event.0,event.1,event.2,event.3,now,now])?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn discoveries(&self, channel: Option<&str>, limit: usize) -> Result<Vec<Value>> {
        let db = self.store.connection()?;
        if let Some(id) = channel {
            rows(
                &db,
                "SELECT * FROM websub_videos WHERE channel_id=? ORDER BY last_seen_at DESC LIMIT ?",
                params![id, limit],
            )
        } else {
            rows(
                &db,
                "SELECT * FROM websub_videos ORDER BY last_seen_at DESC LIMIT ?",
                [limit],
            )
        }
    }
    pub fn jobs(&self, limit: usize) -> Result<Value> {
        let settings = self.settings.lock().unwrap().clone();
        let ready = self.ready(&settings);
        let db = self.store.connection()?;
        let n = store::now();
        let mut jobs = if ready {
            rows(&db,"SELECT v.video_id,v.title FROM auto_live_jobs j JOIN auto_live_videos v USING(video_id) JOIN websub_channels c USING(channel_id) WHERE j.state='queued' AND c.enabled=1 AND v.state='live' AND v.checked_at>=? AND v.deadline>? ORDER BY j.created_at,j.video_id LIMIT ?",params![n-90.0,n,limit])?
        } else {
            Vec::new()
        };
        for j in &mut jobs {
            j["source_url"] = json!(format!(
                "https://www.youtube.com/watch?v={}",
                j["video_id"].as_str().unwrap_or("")
            ));
        }
        let control = row(
            &db,
            "SELECT next_api_at,last_error FROM auto_live_control WHERE id=1",
            [],
        )?;
        Ok(
            json!({"ready":ready,"enabled":settings.enabled,"api_key_configured":!settings.key.is_empty(),"max_captures":limit,"jobs":jobs,"next_api_at":control["next_api_at"],"last_error":control["last_error"]}),
        )
    }
    pub fn claim(&self, video: &str) -> Result<(String, String)> {
        if !valid_video(video) {
            bail!("Invalid automatic video ID");
        }
        if !self.ready(&self.settings.lock().unwrap()) {
            bail!("Automatic transcription is not configured");
        }
        let mut db = self.store.connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let j=row(&tx,"SELECT j.*,v.title,v.state AS video_state,v.checked_at,v.deadline,c.enabled FROM auto_live_jobs j JOIN auto_live_videos v USING(video_id) JOIN websub_channels c USING(channel_id) WHERE video_id=?",[video])?;
        let title = j["title"].as_str().unwrap_or("").to_owned();
        if let Some(id) = j["run_id"].as_str() {
            if j["session_id"] != self.store.owner
                || ["stopped", "interrupted"].contains(&j["state"].as_str().unwrap_or(""))
            {
                bail!("Automatic transcription was already handled");
            }
            return Ok((id.into(), title));
        }
        let now = store::now();
        if j["state"] != "queued"
            || j["enabled"] != 1
            || j["video_state"] != "live"
            || j["checked_at"].as_f64().unwrap_or(0.0) < now - 90.0
            || j["deadline"].as_f64().unwrap_or(0.0) <= now
        {
            bail!("The automatic job needs a fresh live confirmation");
        }
        let id = uuid::Uuid::new_v4().simple().to_string()[..12].to_owned();
        tx.execute("UPDATE auto_live_jobs SET state='starting',run_id=?,session_id=?,updated_at=? WHERE video_id=?",params![id,self.store.owner,now,video])?;
        tx.commit()?;
        Ok((id, title))
    }
    pub fn cancel(&self, video: &str) -> Result<Value> {
        let db = self.store.connection()?;
        let job = row(
            &db,
            "SELECT run_id FROM auto_live_jobs WHERE video_id=?",
            [video],
        )?;
        db.execute(
            "UPDATE auto_live_jobs SET state='stopped',updated_at=? WHERE video_id=?",
            params![store::now(), video],
        )?;
        Ok(json!({"video_id":video,"state":"stopped","run_id":job["run_id"]}))
    }
    pub fn history(&self) -> Result<Vec<Value>> {
        let db = self.store.connection()?;
        let mut result=rows(&db,"SELECT v.*,j.state AS job_state,j.run_id,j.snapshot FROM auto_live_videos v LEFT JOIN auto_live_jobs j USING(video_id) ORDER BY v.discovery_seen_at DESC,v.video_id LIMIT 100",[])?;
        for item in &mut result {
            let snapshot = item["snapshot"]
                .as_str()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .unwrap_or(json!({}));
            item.as_object_mut().unwrap().remove("snapshot");
            let id = item["video_id"].as_str().unwrap_or("");
            let observations = rows(
                &db,
                "SELECT state,observed_at FROM auto_live_observations WHERE video_id=?",
                [id],
            )?;
            let time = |state: &str| {
                observations
                    .iter()
                    .find(|v| v["state"] == state)
                    .map(|v| v["observed_at"].clone())
                    .unwrap_or(Value::Null)
            };
            let up = time("upcoming");
            let live = time("live");
            let started = snapshot["chunk_count"].as_u64().unwrap_or(0) > 0;
            item["validation"] = json!({"upcoming_confirmed_at":up,"live_confirmed_at":live,"run_id":item["run_id"],"transcription_started":started,"phase":if started&&!up.is_null()&&!live.is_null(){"transition_verified"}else if started{"transcribing"}else if !live.is_null(){"live_confirmed"}else if !up.is_null(){"waiting_for_live"}else{"discovered"}});
        }
        Ok(result)
    }

    fn tick(&self) -> Result<()> {
        let settings = self.settings.lock().unwrap().clone();
        if !self.management || settings.base.is_empty() {
            return Ok(());
        }
        let db = self.store.connection()?;
        let now = store::now();
        let due=rows(&db,"SELECT * FROM websub_channels WHERE next_attempt_at<=? AND (enabled=1 OR status<>'disabled') ORDER BY next_attempt_at LIMIT 20",[now])?;
        for channel in due {
            let id = channel["channel_id"].as_str().unwrap_or("");
            let mode = if channel["enabled"] == 1 {
                "subscribe"
            } else {
                "unsubscribe"
            };
            let revision = channel["pending_revision"].as_i64().unwrap_or(0) + 1;
            if db.execute("UPDATE websub_channels SET status=?,pending_mode=?,pending_until=?,pending_revision=?,next_attempt_at=?,updated_at=? WHERE channel_id=? AND pending_revision=?",params![if mode=="subscribe"{"subscribing"}else{"unsubscribing"},mode,now+60.0,revision,now+60.0,now,id,revision-1])?!=1{continue;}
            let mut form = url::form_urlencoded::Serializer::new(String::new());
            for (k, v) in [
                (
                    "hub.callback",
                    channel["callback_url"].as_str().unwrap_or(""),
                ),
                ("hub.topic", channel["topic"].as_str().unwrap_or("")),
                ("hub.mode", mode),
                ("hub.verify", "async"),
                ("hub.secret", channel["secret"].as_str().unwrap_or("")),
                ("hub.lease_seconds", "86400"),
            ] {
                form.append_pair(k, v);
            }
            let body = form.finish();
            if self.settings.lock().unwrap().revision != settings.revision {
                return Ok(());
            }
            if https("https://pubsubhubbub.appspot.com/subscribe", Some(&body))
                .map(|(status, _)| status)
                != Ok(202)
            {
                db.execute("UPDATE websub_channels SET status='error',pending_mode=NULL,pending_until=NULL,last_error='Hub request failed.',next_attempt_at=?,updated_at=? WHERE channel_id=? AND pending_revision=?",params![store::now()+60.0,store::now(),id,revision])?;
            }
        }
        if !self.ready(&settings) {
            return Ok(());
        }
        self.track(&settings)
    }
    fn track(&self, settings: &Settings) -> Result<()> {
        let mut db = self.store.connection()?;
        let n = store::now();
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("INSERT OR IGNORE INTO auto_live_videos(video_id,channel_id,title,discovery_seen_at,deadline,next_check_at) SELECT v.video_id,v.channel_id,COALESCE(v.title,''),v.last_seen_at,v.first_seen_at+604800,? FROM websub_videos v JOIN websub_channels c USING(channel_id) WHERE c.enabled=1",[n])?;
        tx.execute("UPDATE auto_live_videos SET state=CASE WHEN state IN ('regular','unavailable') THEN 'new' ELSE state END,next_check_at=MIN(next_check_at,?),discovery_seen_at=(SELECT v.last_seen_at FROM websub_videos v WHERE v.channel_id=auto_live_videos.channel_id AND v.video_id=auto_live_videos.video_id) WHERE state IN ('new','upcoming','live','regular','unavailable') AND EXISTS(SELECT 1 FROM websub_videos v WHERE v.channel_id=auto_live_videos.channel_id AND v.video_id=auto_live_videos.video_id AND v.last_seen_at>auto_live_videos.discovery_seen_at)",[n])?;
        tx.execute("UPDATE auto_live_videos SET state='expired' WHERE state IN ('new','upcoming','live') AND (deadline<=? OR check_count>=1000)",[n])?;
        tx.execute("UPDATE auto_live_jobs SET state='expired',updated_at=? WHERE state='queued' AND video_id IN(SELECT video_id FROM auto_live_videos WHERE state IN('ended','regular','unavailable','expired'))",[n])?;
        let control = row(
            &tx,
            "SELECT next_api_at FROM auto_live_control WHERE id=1",
            [],
        )?;
        let due = if control["next_api_at"].as_f64().unwrap_or(0.0) <= n {
            rows(&tx,"SELECT v.* FROM auto_live_videos v JOIN websub_channels c USING(channel_id) LEFT JOIN auto_live_jobs j USING(video_id) WHERE c.enabled=1 AND v.state IN ('new','upcoming','live') AND v.next_check_at<=? AND (j.state IS NULL OR j.state='queued') ORDER BY v.next_check_at LIMIT 50",[n])?
        } else {
            Vec::new()
        };
        tx.commit()?;
        if due.is_empty() {
            return Ok(());
        }
        let ids = due
            .iter()
            .filter_map(|v| v["video_id"].as_str())
            .collect::<Vec<_>>()
            .join(",");
        let mut endpoint = url::Url::parse("https://www.googleapis.com/youtube/v3/videos")?;
        endpoint
            .query_pairs_mut()
            .append_pair("part", "snippet,liveStreamingDetails")
            .append_pair("id", &ids)
            .append_pair("key", &settings.key);
        let response = https(endpoint.as_str(), None)
            .ok()
            .filter(|(status, _)| *status == 200)
            .and_then(|(_, body)| serde_json::from_slice::<Value>(&body).ok());
        if self.settings.lock().unwrap().revision != settings.revision {
            return Ok(());
        }
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let at = store::now();
        if let Some(response) = response {
            for video in due {
                let id = video["video_id"].as_str().unwrap_or("");
                let item = response["items"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|v| v["id"] == id);
                let (state, title, scheduled, actual, end) = match item {
                    Some(v) if v["snippet"]["channelId"] == video["channel_id"] => {
                        let details = &v["liveStreamingDetails"];
                        let date = |name| {
                            details[name]
                                .as_str()
                                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                                .map(|d| d.timestamp() as f64)
                        };
                        let end = date("actualEndTime");
                        let actual = date("actualStartTime");
                        let scheduled = date("scheduledStartTime");
                        let state = if end.is_some() {
                            "ended"
                        } else if v["snippet"]["liveBroadcastContent"] == "live" || actual.is_some()
                        {
                            "live"
                        } else if v["snippet"]["liveBroadcastContent"] == "upcoming"
                            || scheduled.is_some()
                        {
                            "upcoming"
                        } else {
                            "regular"
                        };
                        (
                            state,
                            v["snippet"]["title"]
                                .as_str()
                                .unwrap_or(video["title"].as_str().unwrap_or(""))
                                .to_string(),
                            scheduled,
                            actual,
                            end,
                        )
                    }
                    _ => (
                        "unavailable",
                        video["title"].as_str().unwrap_or("").to_owned(),
                        None,
                        None,
                        None,
                    ),
                };
                let delay = if state == "upcoming" {
                    if scheduled.unwrap_or(at) - at > 3600.0 {
                        3600.0
                    } else if scheduled.unwrap_or(at) - at > 300.0 {
                        300.0
                    } else {
                        30.0
                    }
                } else {
                    30.0
                };
                tx.execute("UPDATE auto_live_videos SET state=?,title=?,next_check_at=?,checked_at=?,check_count=check_count+1,scheduled_start_at=?,actual_start_at=?,actual_end_at=?,last_error=NULL WHERE video_id=?",params![state,title,at+delay,at,scheduled,actual,end,id])?;
                tx.execute(
                    "INSERT OR IGNORE INTO auto_live_observations VALUES(?,?,?)",
                    params![id, state, at],
                )?;
                if state == "live" {
                    tx.execute("INSERT OR IGNORE INTO auto_live_jobs(video_id,state,created_at,updated_at) VALUES(?,'queued',?,?)",params![id,at,at])?;
                } else if ["ended", "regular", "unavailable"].contains(&state) {
                    tx.execute("UPDATE auto_live_jobs SET state='expired',updated_at=? WHERE video_id=? AND state='queued'",params![at,id])?;
                }
            }
            tx.execute(
                "UPDATE auto_live_control SET next_api_at=0,last_error=NULL WHERE id=1",
                [],
            )?;
        } else {
            for v in due {
                tx.execute("UPDATE auto_live_videos SET next_check_at=?,check_count=check_count+1,last_error='YouTube status check is unavailable.' WHERE video_id=?",params![at+60.0,v["video_id"].as_str().unwrap_or("")])?;
            }
            tx.execute("UPDATE auto_live_control SET next_api_at=?,last_error='YouTube status check is unavailable.' WHERE id=1",[at+60.0])?;
        }
        tx.commit()?;
        Ok(())
    }
}

fn constant_equal(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len() && left.iter().zip(right).fold(0u8, |a, (l, r)| a | (*l ^ *r)) == 0
}

fn https(url: &str, form: Option<&str>) -> std::result::Result<(u16, Vec<u8>), ()> {
    // curl reads the URL and form from stdin, so API keys and subscription secrets
    // never enter the OS command line or error logs; redirects are disabled.
    let mut process = ManagedChild::spawn(
        command("curl.exe")
            .args([
                "--silent",
                "--show-error",
                "--max-time",
                "10",
                "--max-filesize",
                "2097152",
                "--write-out",
                "\n%{http_code}",
                "--config",
                "-",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null()),
    )
    .map_err(|_| ())?;
    let mut config = format!("url = \"{}\"\n", url.replace('"', "%22"));
    if let Some(body) = form {
        config.push_str(&format!(
            "header = \"Content-Type: application/x-www-form-urlencoded\"\ndata = \"{body}\"\n"
        ));
    }
    let mut stdin = process.child.stdin.take().ok_or(())?;
    stdin.write_all(config.as_bytes()).map_err(|_| ())?;
    drop(stdin);
    let mut stdout = process.child.stdout.take().ok_or(())?;
    let mut body = Vec::new();
    stdout.read_to_end(&mut body).map_err(|_| ())?;
    let status = process.child.wait().map_err(|_| ())?;
    if !status.success() {
        return Err(());
    }
    let split = body.iter().rposition(|b| *b == b'\n').ok_or(())?;
    let status = std::str::from_utf8(&body[split + 1..])
        .map_err(|_| ())?
        .parse::<u16>()
        .map_err(|_| ())?;
    body.truncate(split);
    Ok((status, body))
}

fn parse_feed(body: &[u8], channel: &str) -> Result<Vec<(String, String, String, String)>> {
    let mut reader = Reader::from_reader(body);
    reader.config_mut().trim_text(true);
    let mut field = String::new();
    let mut entry = None;
    let mut result = Vec::new();
    loop {
        match reader.read_event()? {
            Event::Start(start) => {
                let local = String::from_utf8_lossy(start.local_name().as_ref()).into_owned();
                if local == "entry" {
                    entry = Some(HashMap::<String, String>::new());
                }
                field = local;
            }
            Event::Text(text) => {
                if let Some(entry) = &mut entry {
                    let value = text.decode()?.to_string();
                    if ["videoId", "channelId", "title", "published", "updated"]
                        .contains(&field.as_str())
                    {
                        entry.entry(field.clone()).or_default().push_str(&value);
                    }
                }
            }
            Event::End(end) => {
                if end.local_name().as_ref() == b"entry" {
                    if let Some(entry) = entry.take() {
                        let id = entry.get("videoId").context("Missing video ID")?;
                        if !valid_video(id)
                            || entry.get("channelId").map(String::as_str) != Some(channel)
                        {
                            bail!("Invalid discovery entry");
                        }
                        result.push((
                            id.clone(),
                            entry.get("title").cloned().unwrap_or_default(),
                            entry.get("published").cloned().unwrap_or_default(),
                            entry.get("updated").cloned().unwrap_or_default(),
                        ));
                        if result.len() > 100 {
                            bail!("Too many feed entries");
                        }
                    }
                }
                field.clear();
            }
            Event::DocType(_) => bail!("XML DTD is not permitted"),
            Event::Eof => break,
            _ => {}
        }
    }
    Ok(result)
}
