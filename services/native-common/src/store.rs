use anyhow::{anyhow, Result};
use rusqlite::{types::ValueRef, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

pub const ACTIVE: &[&str] = &[
    "queued",
    "probing",
    "capturing",
    "transcribing",
    "draining",
    "reconnecting",
    "stopping",
];
pub fn now() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}
pub fn utc_now() -> String {
    chrono::Utc::now().to_rfc3339()
}
pub fn active(value: &Value) -> bool {
    value["status"]
        .as_str()
        .is_some_and(|s| ACTIVE.contains(&s))
}
pub fn private(value: &Value) -> bool {
    value["source_type"] == "windows_app"
}

pub fn table_exists(db: &Connection, name: &str) -> Result<bool> {
    Ok(db
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            [name],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

pub fn rows(db: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Vec<Value>> {
    let mut statement = db.prepare(sql)?;
    let keys: Vec<String> = statement
        .column_names()
        .iter()
        .map(|s| s.to_string())
        .collect();
    let mut rows = statement.query(args)?;
    let mut result = Vec::new();
    while let Some(row) = rows.next()? {
        let mut object = serde_json::Map::new();
        for (index, key) in keys.iter().enumerate() {
            let value = match row.get_ref(index)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(n) => json!(n),
                ValueRef::Real(n) => json!(n),
                ValueRef::Text(bytes) => json!(String::from_utf8_lossy(bytes)),
                ValueRef::Blob(_) => Value::Null,
            };
            object.insert(key.clone(), value);
        }
        result.push(Value::Object(object));
    }
    Ok(result)
}

pub fn row(db: &Connection, sql: &str, args: impl rusqlite::Params) -> Result<Value> {
    rows(db, sql, args)?
        .into_iter()
        .next()
        .ok_or_else(|| anyhow!("Not found"))
}
