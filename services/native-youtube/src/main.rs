use anyhow::{bail, Context, Result};
use innertube_rs::{
    models::format::{FormatFilter, FormatType, QualityPreference},
    Innertube,
};
use serde_json::{json, Value};
use std::time::Duration;
use url::Url;

const AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36";

fn valid_id(id: &str) -> bool {
    id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn source(input: &str) -> Result<(Url, Option<String>)> {
    let url = Url::parse(input)?;
    let host = url.host_str().unwrap_or("").trim_start_matches("www.");
    if !["http", "https"].contains(&url.scheme())
        || !["youtube.com", "m.youtube.com", "youtu.be"].contains(&host)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
    {
        bail!("Invalid YouTube URL");
    }
    let parts: Vec<_> = url.path_segments().into_iter().flatten().collect();
    let id = if host == "youtu.be" {
        parts.first().map(|s| s.to_string())
    } else if parts.first() == Some(&"watch") {
        url.query_pairs()
            .find(|(k, _)| k == "v")
            .map(|(_, v)| v.into_owned())
    } else if parts
        .first()
        .is_some_and(|v| ["live", "embed", "shorts", "v"].contains(v))
    {
        parts.get(1).map(|v| v.to_string())
    } else {
        None
    };
    if let Some(id) = id {
        if !valid_id(&id) {
            bail!("Invalid video ID");
        }
        return Ok((
            Url::parse(&format!("https://www.youtube.com/watch?v={id}"))?,
            Some(id),
        ));
    }
    if host == "youtu.be" || parts.last() != Some(&"live") {
        bail!("Expected a YouTube video or channel live URL");
    }
    let mut target = url.clone();
    target
        .set_scheme("https")
        .map_err(|_| anyhow::anyhow!("Invalid URL"))?;
    target.set_query(None);
    target.set_fragment(None);
    Ok((target, None))
}

fn embedded_player(page: &str) -> Result<Value> {
    for marker in [
        "var ytInitialPlayerResponse =",
        "ytInitialPlayerResponse =",
        "\"ytInitialPlayerResponse\":",
    ] {
        if let Some((_, rest)) = page.split_once(marker) {
            let mut stream =
                serde_json::Deserializer::from_str(rest.trim_start()).into_iter::<Value>();
            if let Some(Ok(value)) = stream.next() {
                return Ok(value);
            }
        }
    }
    bail!("YouTube did not return player metadata")
}

fn metadata(player: &Value, expected: Option<&str>) -> Result<Value> {
    let details = &player["videoDetails"];
    let status = player["playabilityStatus"]["status"].as_str().unwrap_or("");
    let id = details["videoId"]
        .as_str()
        .or(expected)
        .context("Video ID unavailable")?;
    if !valid_id(id) || expected.is_some_and(|v| v != id) {
        bail!("Unexpected video identity");
    }
    let live = &player["microformat"]["playerMicroformatRenderer"]["liveBroadcastDetails"];
    let ended = live["endTimestamp"].is_string();
    let active =
        status == "OK" && !ended && (details["isLive"] == true || live["isLiveNow"] == true);
    let kind = if active {
        "is_live"
    } else if ended || details["isLiveContent"] == true && status == "OK" {
        "was_live"
    } else if status == "LIVE_STREAM_OFFLINE" || live["startTimestamp"].is_string() {
        "is_upcoming"
    } else {
        "not_live"
    };
    if status != "OK" && kind != "is_upcoming" {
        bail!("YouTube video is unavailable ({status})");
    }
    Ok(
        json!({"id":id,"title":details["title"],"channel":details["author"],"channel_id":details["channelId"],"is_live":active,"live_status":kind}),
    )
}

fn media_url(value: &str) -> Result<String> {
    let url = Url::parse(value)?;
    let host = url.host_str().unwrap_or("");
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !(host == "manifest.googlevideo.com" || host.ends_with(".googlevideo.com"))
    {
        bail!("Invalid YouTube media URL");
    }
    Ok(value.to_owned())
}

async fn watch(target: &Url) -> Result<Value> {
    let client = reqwest::Client::builder()
        .user_agent(AGENT)
        .timeout(Duration::from_secs(8))
        .build()?;
    let page = client
        .get(target.clone())
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await?
        .error_for_status()?
        .text()
        .await?;
    embedded_player(&page)
}

async fn run(mode: &str, input: &str) -> Result<Value> {
    let (target, expected) = source(input)?;
    let page = watch(&target).await.ok();
    if mode == "probe" {
        if let Some(player) = &page {
            if let Ok(meta) = metadata(player, expected.as_deref()) {
                return Ok(meta);
            }
        }
    }
    let id = expected
        .or_else(|| {
            page.as_ref()?
                .pointer("/videoDetails/videoId")?
                .as_str()
                .map(str::to_owned)
        })
        .context("Unable to resolve the channel's current video")?;
    if !valid_id(&id) {
        bail!("Invalid resolved video identity");
    }
    // Use the watch-page manifest where available, avoiding a player bootstrap for live HLS.
    if mode == "resolve" {
        if let Some(player) = &page {
            let meta = metadata(player, Some(&id))?;
            if meta["is_live"] == true {
                for (field, kind) in [("hlsManifestUrl", "hls"), ("dashManifestUrl", "dash")] {
                    if let Some(url) = player["streamingData"][field].as_str() {
                        return Ok(json!({"url":media_url(url)?,"kind":kind}));
                    }
                }
            }
        }
    }
    let yt = Innertube::new()
        .await
        .context("YouTube player initialization failed")?;
    let response = yt
        .get_video_info(&id)
        .await
        .context("YouTube player request failed")?;
    let player = serde_json::to_value(&response)?;
    let meta = metadata(&player, Some(&id))?;
    if mode == "probe" {
        return Ok(meta);
    }
    if meta["live_status"] == "is_upcoming" {
        bail!("Broadcast has not started");
    }
    if meta["is_live"] == true {
        // The default player fallback prioritizes downloadable adaptive formats.
        // Live playback clients often publish an HLS manifest instead.
        let mut dash = None;
        if let Some(streams) = response.streaming_data {
            if let Some(url) = streams.hls_manifest_url {
                return Ok(json!({"url":media_url(&url)?,"kind":"hls"}));
            }
            dash = streams.dash_manifest_url;
        }
        for client in ["iOS", "VISIONOS", "ANDROID_VR", "MWEB", "TVHTML5"] {
            let options = innertube_rs::models::video::GetVideoInfoOptions {
                client: Some(client.to_owned()),
                ..Default::default()
            };
            if let Ok(info) = yt.get_basic_info(&id, Some(&options)).await {
                if info.player_response.playability_status.status != "OK" {
                    continue;
                }
                if let Some(streams) = info.player_response.streaming_data {
                    if let Some(url) = streams.hls_manifest_url {
                        return Ok(json!({"url":media_url(&url)?,"kind":"hls"}));
                    }
                    dash = dash.or(streams.dash_manifest_url);
                }
            }
        }
        if let Some(url) = dash {
            return Ok(json!({"url":media_url(&url)?,"kind":"dash"}));
        }
        bail!("No supported live HLS or DASH manifest is available");
    }
    let audio = FormatFilter {
        format_type: FormatType::AudioOnly,
        quality: QualityPreference::Highest,
        container: None,
    };
    let mixed = FormatFilter {
        format_type: FormatType::AudioVideo,
        quality: QualityPreference::Highest,
        container: None,
    };
    let selected = innertube_rs::endpoints::player::select_format(&response, &audio)
        .or_else(|_| innertube_rs::endpoints::player::select_format(&response, &mixed))?;
    let url = innertube_rs::endpoints::player::resolve_stream_url_full(
        selected,
        &yt.player.decipherer,
        yt.session.po_token.as_deref(),
        None,
    )?;
    Ok(json!({"url":media_url(&url)?,"kind":"file"}))
}

#[tokio::main]
async fn main() {
    let args: Vec<_> = std::env::args().collect();
    let result = async {
        if args.len() != 3 || !["probe", "resolve"].contains(&args[1].as_str()) {
            bail!("Usage: youtube-source probe|resolve URL");
        }
        tokio::time::timeout(Duration::from_secs(32), run(&args[1], &args[2]))
            .await
            .context("YouTube request timed out")?
    }
    .await;
    match result {
        Ok(value) => println!("{value}"),
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn player_metadata_distinguishes_upcoming_active_and_ended() {
        let mut player = embedded_player(r#"<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"abcdefghijk","title":"test","isLiveContent":true},"playabilityStatus":{"status":"LIVE_STREAM_OFFLINE"}};</script>"#).unwrap();
        assert_eq!(
            metadata(&player, Some("abcdefghijk")).unwrap()["live_status"],
            "is_upcoming"
        );
        player["playabilityStatus"]["status"] = json!("OK");
        player["videoDetails"]["isLive"] = json!(true);
        assert_eq!(metadata(&player, None).unwrap()["live_status"], "is_live");
        player["microformat"] =
            json!({"playerMicroformatRenderer":{"liveBroadcastDetails":{"endTimestamp":"now"}}});
        assert_eq!(metadata(&player, None).unwrap()["live_status"], "was_live");
        assert!(metadata(&player, Some("aaaaaaaaaaa")).is_err());
    }
    #[test]
    fn accepts_only_youtube_source_and_cdn() {
        assert_eq!(
            source("https://youtu.be/abcdefghijk").unwrap().1.as_deref(),
            Some("abcdefghijk")
        );
        assert!(source("https://youtube.com.evil.test/watch?v=abcdefghijk").is_err());
        assert!(media_url("https://r1.googlevideo.com/videoplayback").is_ok());
        assert!(media_url("https://googlevideo.com.evil.test/video").is_err());
    }
}
