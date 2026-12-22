use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
};

fn read_json(path: &Path) -> Option<Value> {
    let raw = fs::read(path).ok()?;
    if raw.len() > 8192 {
        return None;
    }
    serde_json::from_slice(&raw).ok()
}

fn add_terms(terms: &mut Vec<String>, value: &Value) {
    for item in value.as_array().into_iter().flatten().take(60) {
        if let Some(term) = item
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= 60)
        {
            if !terms.iter().any(|existing| existing == term) {
                terms.push(term.to_owned());
            }
        }
    }
}

fn extension_profiles(data: &Path) -> Vec<PathBuf> {
    let Some(registry) = read_json(&data.join("asr-extension-profiles.json")) else {
        return Vec::new();
    };
    let Some(entries) = registry.as_array() else {
        return Vec::new();
    };
    entries
        .iter()
        .take(8)
        .filter_map(|entry| {
            let profile = PathBuf::from(entry["profile"].as_str()?);
            let binary = Path::new(entry["binary"].as_str()?);
            let configuration = Path::new(entry["configuration"].as_str()?);
            let stop = Path::new(entry["stop"].as_str()?);
            let required = entry["requiredFiles"].as_array()?;
            if binary.is_file()
                && configuration.is_file()
                && !stop.exists()
                && required
                    .iter()
                    .all(|file| file.as_str().is_some_and(|path| Path::new(path).is_file()))
                && profile.is_file()
            {
                Some(profile)
            } else {
                None
            }
        })
        .collect()
}

pub fn prompt(data: &Path, profiles: &[PathBuf], source: &Value) -> Option<String> {
    if crate::store::private(source) {
        return None;
    }
    let settings = read_json(&data.join("asr-quality.json"))?;
    if settings["version"] != 1 || settings["enabled"] != true {
        return None;
    }
    let mut terms = Vec::new();
    let mut use_names = false;
    let installed = extension_profiles(data);
    for path in profiles.iter().chain(&installed).take(16) {
        let Some(profile) = read_json(path) else {
            continue;
        };
        if profile["version"] != 1 {
            continue;
        }
        if let Some(channels) = profile["channel_ids"].as_array() {
            if !source["channel_id"].is_string() || !channels.contains(&source["channel_id"]) {
                continue;
            }
        } else if !profile["channel_ids"].is_null() {
            continue;
        }
        add_terms(&mut terms, &profile["terms"]);
        use_names |= profile["include_configured_names"] == true;
    }
    add_terms(&mut terms, &settings["terms"]);
    if use_names {
        add_terms(&mut terms, &settings["names"]);
    }
    (!terms.is_empty()).then(|| terms.join(", ").chars().take(600).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn optional_profile_is_scoped_to_matching_sources() -> anyhow::Result<()> {
        let data = std::env::temp_dir().join(format!("asr-profile-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&data)?;
        fs::write(
            data.join("asr-quality.json"),
            json!({"version":1,"enabled":true,"names":["사용자 별칭"]}).to_string(),
        )?;
        let profile = data.join("profile.json");
        fs::write(&profile,json!({"version":1,"channel_ids":["synthetic-channel"],"terms":["전문 용어"],"include_configured_names":true}).to_string())?;
        let selected = json!({"source_type":"youtube","channel_id":"synthetic-channel"});
        assert_eq!(prompt(&data, &[], &selected), None);
        assert_eq!(
            prompt(&data, &[profile.clone()], &selected).as_deref(),
            Some("전문 용어, 사용자 별칭")
        );
        assert_eq!(
            prompt(
                &data,
                &[profile.clone()],
                &json!({"source_type":"youtube","channel_id":"other"})
            ),
            None
        );
        assert_eq!(
            prompt(
                &data,
                &[profile],
                &json!({"source_type":"windows_app","channel_id":"synthetic-channel"})
            ),
            None
        );
        Ok(())
    }

    #[test]
    fn extension_activation_changes_profiles_without_an_engine_restart() -> anyhow::Result<()> {
        let data = std::env::temp_dir().join(format!("extension-profile-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&data)?;
        fs::write(
            data.join("asr-quality.json"),
            json!({"version":1,"enabled":true}).to_string(),
        )?;
        let profile = data.join("profile.json");
        let binary = data.join("extension.exe");
        let configuration = data.join("settings");
        let stop = data.join("stop");
        fs::write(
            &profile,
            json!({"version":1,"channel_ids":["test-channel"],"terms":["전문 용어"]}).to_string(),
        )?;
        fs::write(&configuration, "")?;
        fs::write(
            data.join("asr-extension-profiles.json"),
            json!([{
                "profile":profile, "binary":binary, "configuration":configuration,
                "stop":stop,"requiredFiles":[]
            }])
            .to_string(),
        )?;
        let snapshot = json!({"source_type":"youtube","channel_id":"test-channel"});
        assert_eq!(prompt(&data, &[], &snapshot), None);
        fs::write(&binary, "")?;
        assert_eq!(prompt(&data, &[], &snapshot).as_deref(), Some("전문 용어"));
        fs::write(&stop, "")?;
        assert_eq!(prompt(&data, &[], &snapshot), None);
        fs::remove_file(&stop)?;
        assert_eq!(prompt(&data, &[], &snapshot).as_deref(), Some("전문 용어"));
        Ok(())
    }
}
