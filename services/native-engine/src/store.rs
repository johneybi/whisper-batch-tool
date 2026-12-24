use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

pub use native_common::store::{active, now, private, row, rows, table_exists, utc_now};

#[derive(Clone)]
pub struct Store {
    path: PathBuf,
    pub owner: String,
}

impl Store {
    pub fn for_callbacks(path: &Path) -> Result<Self> {
        if !path.is_file() {
            bail!("The live database must be prepared before starting WebSub ingress");
        }
        Ok(Self {
            path: path.to_path_buf(),
            owner: uuid::Uuid::new_v4().simple().to_string(),
        })
    }

    pub fn open(path: &Path) -> Result<Self> {
        fs::create_dir_all(path.parent().context("Database parent missing")?)?;
        let store = Self {
            path: path.to_path_buf(),
            owner: uuid::Uuid::new_v4().simple().to_string(),
        };
        let mut db = store.connection()?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS live_recovery (run_id TEXT PRIMARY KEY,snapshot TEXT NOT NULL,intent TEXT NOT NULL,owner TEXT NOT NULL,updated REAL NOT NULL,attempts TEXT NOT NULL DEFAULT '[]');")?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let interrupted: Vec<(String, String)> = {
            let mut query = tx.prepare("SELECT run_id,snapshot FROM live_recovery WHERE owner<>? AND intent IN ('running','paused','pending')")?;
            let rows = query.query_map([&store.owner], |row| Ok((row.get(0)?, row.get(1)?)))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()?
        };
        for (id, raw) in interrupted {
            let mut snapshot: Value = serde_json::from_str(&raw)?;
            if private(&snapshot) {
                snapshot["status"] = json!("interrupted");
                snapshot["message"] = json!("앱 캡처 중단 · 다시 시작할 앱을 선택하세요.");
                tx.execute(
                    "UPDATE live_recovery SET intent='finished',snapshot=? WHERE run_id=?",
                    params![snapshot.to_string(), id],
                )?;
            }
        }
        tx.execute("UPDATE live_recovery SET intent='pending' WHERE owner<>? AND intent IN ('running','paused')", [&store.owner])?;
        tx.commit()?;
        Ok(store)
    }

    pub fn connection(&self) -> Result<Connection> {
        let db = Connection::open(&self.path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        Ok(db)
    }

    pub fn save(&self, run: &Value) -> Result<()> {
        let id = run["id"].as_str().context("Missing run ID")?;
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let old: Option<(String, String)> = tx
            .query_row(
                "SELECT intent,owner FROM live_recovery WHERE run_id=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if old
            .as_ref()
            .is_some_and(|(intent, owner)| owner != &self.owner || intent == "pending")
        {
            bail!("Checkpoint owner changed");
        }
        let desired = if old.as_ref().is_some_and(|(intent, _)| intent == "stopped") {
            "stopped"
        } else if active(run) {
            "running"
        } else {
            "finished"
        };
        tx.execute("INSERT INTO live_recovery(run_id,snapshot,intent,owner,updated) VALUES(?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET snapshot=excluded.snapshot,intent=excluded.intent,updated=excluded.updated",params![id,run.to_string(),desired,self.owner,now()])?;
        if run["auto_video_id"].is_string() {
            let state = if active(run) {
                "running"
            } else {
                run["status"].as_str().unwrap_or("failed")
            };
            tx.execute("UPDATE auto_live_jobs SET state=CASE WHEN state IN ('stopped','interrupted') THEN state ELSE ? END,snapshot=?,updated_at=? WHERE run_id=?",params![state,run.to_string(),now(),id])?;
        }
        tx.commit()?;
        Ok(())
    }

    fn archived(raw: String, intent: String) -> Result<Value> {
        let mut snapshot: Value = serde_json::from_str(&raw)?;
        match intent.as_str() {
            "pending" | "paused" | "attention" => {
                snapshot["status"] = json!("interrupted");
                snapshot["message"] = json!(if intent == "attention" {
                    "반복 복구 실패 · 확인 필요"
                } else {
                    "앱 종료로 중단 · 이어받기 대기"
                });
            }
            "stopped" => {
                snapshot["status"] = json!("stopped");
                snapshot["message"] = json!("사용자 중지 · 자동 재개하지 않음");
            }
            _ => {}
        }
        Ok(snapshot)
    }

    pub fn list(&self, all_history: bool) -> Result<Vec<Value>> {
        let db = self.connection()?;
        let limit = if all_history { -1i64 } else { 100 };
        let mut q =
            db.prepare("SELECT snapshot,intent FROM live_recovery ORDER BY updated DESC LIMIT ?")?;
        let records = q.query_map([limit], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        let mut runs = Vec::new();
        for record in records {
            let (raw, intent) = record?;
            runs.push(Self::archived(raw, intent)?);
        }
        if table_exists(&db, "auto_live_jobs")? {
            let mut q = db.prepare("SELECT snapshot,state FROM auto_live_jobs WHERE snapshot IS NOT NULL ORDER BY updated_at DESC LIMIT ?")?;
            for row in q.query_map([limit], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })? {
                let (snapshot, state) = row?;
                let mut run: Value = serde_json::from_str(&snapshot)?;
                if state == "interrupted" {
                    run["status"] = json!("interrupted");
                }
                if !runs.iter().any(|existing| existing["id"] == run["id"]) {
                    runs.push(run);
                }
            }
        }
        Ok(runs)
    }

    pub fn get(&self, id: &str) -> Result<Option<Value>> {
        let db = self.connection()?;
        let record: Option<(String, String)> = db
            .query_row(
                "SELECT snapshot,intent FROM live_recovery WHERE run_id=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((raw, intent)) = record {
            return Ok(Some(Self::archived(raw, intent)?));
        }
        if table_exists(&db, "auto_live_jobs")? {
            let snapshot: Option<String> = db
                .query_row(
                    "SELECT snapshot FROM auto_live_jobs WHERE run_id=? AND snapshot IS NOT NULL",
                    [id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(snapshot) = snapshot {
                return Ok(Some(serde_json::from_str(&snapshot)?));
            }
        }
        Ok(None)
    }

    pub fn pending(&self, limit: usize) -> Result<Vec<Value>> {
        let db = self.connection()?;
        let mut q = db.prepare(
            "SELECT snapshot FROM live_recovery WHERE intent='pending' ORDER BY updated LIMIT ?",
        )?;
        let mut result = Vec::new();
        for row in q.query_map([limit as u64], |r| r.get::<_, String>(0))? {
            let v: Value = serde_json::from_str(&row?)?;
            if !private(&v) {
                result.push(v);
            }
        }
        Ok(result)
    }

    pub fn claim(&self, id: &str) -> Result<Value> {
        let mut db = self.connection()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (raw, intent, updated, attempts): (String, String, f64, String) = tx
            .query_row(
                "SELECT snapshot,intent,updated,attempts FROM live_recovery WHERE run_id=?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()?
            .context("Run is not awaiting recovery")?;
        let snapshot: Value = serde_json::from_str(&raw)?;
        if intent != "pending" || private(&snapshot) {
            bail!("Run is not awaiting recovery");
        }
        let timestamp = now();
        let mut attempts: Vec<f64> = serde_json::from_str(&attempts)?;
        attempts.retain(|time| timestamp - time < 600.0);
        if timestamp - updated > 86400.0 || attempts.len() >= 3 {
            tx.execute(
                "UPDATE live_recovery SET intent='attention' WHERE run_id=?",
                [id],
            )?;
            tx.commit()?;
            bail!("Recovery limit reached; manual review required");
        }
        attempts.push(timestamp);
        tx.execute(
            "UPDATE live_recovery SET owner=?,intent='running',attempts=? WHERE run_id=?",
            params![self.owner, serde_json::to_string(&attempts)?, id],
        )?;
        tx.commit()?;
        Ok(snapshot)
    }

    pub fn cancel(&self, id: &str) -> Result<()> {
        let db = self.connection()?;
        db.execute(
            "UPDATE live_recovery SET intent='stopped' WHERE run_id=? AND intent<>'finished'",
            [id],
        )?;
        if table_exists(&db, "auto_live_jobs")? {
            db.execute(
                "UPDATE auto_live_jobs SET state='stopped',updated_at=? WHERE run_id=?",
                params![now(), id],
            )?;
        }
        Ok(())
    }

    pub fn release_claim(&self, id: &str) -> Result<()> {
        self.connection()?.execute("UPDATE live_recovery SET intent='pending' WHERE run_id=? AND owner=? AND intent='running'",params![id,self.owner])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_youtube_checkpoint_is_recoverable_but_process_selection_is_not() -> Result<()> {
        let dir = std::env::temp_dir().join(format!("native-recovery-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir)?;
        let db = dir.join("app.db");
        let old = Store::open(&db)?;
        old.save(&json!({"id":"aaaabbbbcccc","source_url":"https://youtu.be/Abcdef12345","status":"capturing","captured_seconds":30.0,"transcript":"saved"}))?;
        old.save(&json!({"id":"dddd11112222","source_type":"windows_app","status":"capturing"}))?;
        let new = Store::open(&db)?;
        let pending = new.pending(10)?;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0]["id"], "aaaabbbbcccc");
        assert_eq!(new.get("dddd11112222")?.unwrap()["status"], "interrupted");
        let claimed = new.claim("aaaabbbbcccc")?;
        assert_eq!(claimed["captured_seconds"], 30.0);
        assert_eq!(claimed["transcript"], "saved");
        new.cancel("aaaabbbbcccc")?;
        assert_eq!(new.get("aaaabbbbcccc")?.unwrap()["status"], "stopped");
        assert!(new.pending(10)?.is_empty());
        fs::remove_file(db)?;
        fs::remove_dir(dir)?;
        Ok(())
    }
}
