pub fn youtube_id(source: &str) -> String {
    if let Ok(url) = url::Url::parse(source) {
        if url.host_str() == Some("youtu.be") {
            return url.path().trim_matches('/').into();
        }
        if let Some((_, id)) = url.query_pairs().find(|(k, _)| k == "v") {
            return id.into_owned();
        }
        if let Some(id) = url.path().split('/').nth(2) {
            return id.into();
        }
    }
    source.into()
}
