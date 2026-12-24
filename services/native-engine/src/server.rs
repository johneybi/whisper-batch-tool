use crate::{
    automation::Automation,
    config::Config,
    native::{self, atomic_write},
    session::{Coordinator, CreateRun},
    store,
};
use anyhow::Result;
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{Cursor, Read, Write},
    path::PathBuf,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

struct Api {
    coordinator: Arc<Coordinator>,
    auto: Arc<Automation>,
    chat_lock: Mutex<()>,
    quality_lock: Mutex<()>,
}
struct HttpError {
    code: u16,
    message: String,
}
impl From<anyhow::Error> for HttpError {
    fn from(error: anyhow::Error) -> Self {
        Self {
            code: 400,
            message: error.to_string(),
        }
    }
}
impl From<serde_json::Error> for HttpError {
    fn from(_: serde_json::Error) -> Self {
        Self {
            code: 422,
            message: "Invalid JSON request".into(),
        }
    }
}
type ApiResult<T> = std::result::Result<T, HttpError>;
fn fail(code: u16, message: impl Into<String>) -> HttpError {
    HttpError {
        code,
        message: message.into(),
    }
}
fn equal(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.as_bytes()
            .iter()
            .zip(b.as_bytes())
            .fold(0u8, |n, (a, b)| n | (*a ^ *b))
            == 0
}
fn header(request: &Request, name: &str) -> Option<String> {
    let values = request
        .headers()
        .iter()
        .filter(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .collect::<Vec<_>>();
    if values.len() == 1 {
        Some(values[0].value.as_str().to_owned())
    } else {
        None
    }
}
fn authorized(request: &Request, token: &str, field: &str, bearer: bool) -> bool {
    token.len() >= 32
        && header(request, field).is_some_and(|h| {
            equal(
                &h,
                &if bearer {
                    format!("Bearer {token}")
                } else {
                    token.into()
                },
            )
        })
}
fn json_body(request: &mut Request) -> ApiResult<Value> {
    let mut body = Vec::new();
    request
        .as_reader()
        .take(8_000_001)
        .read_to_end(&mut body)
        .map_err(|_| fail(400, "Could not read request"))?;
    if body.len() > 8_000_000 {
        return Err(fail(413, "Request is too large"));
    }
    Ok(serde_json::from_slice(&body)?)
}
fn reply(code: u16, value: Value) -> Response<Cursor<Vec<u8>>> {
    Response::from_data(serde_json::to_vec(&value).unwrap_or_default())
        .with_status_code(StatusCode(code))
        .with_header(Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap())
}
fn query(raw: &str) -> ApiResult<HashMap<String, String>> {
    let mut result = HashMap::new();
    for (k, v) in url::form_urlencoded::parse(raw.as_bytes()) {
        if result.insert(k.into_owned(), v.into_owned()).is_some() {
            return Err(fail(400, "Duplicate query parameter"));
        }
    }
    Ok(result)
}

pub fn serve(config: Config, port: u16) -> Result<()> {
    let coordinator = Coordinator::new(config)?;
    let auto = Automation::new(
        coordinator.store.clone(),
        coordinator.config.management_token.len() >= 32,
    )?;
    let api = Arc::new(Api {
        coordinator,
        auto,
        chat_lock: Mutex::new(()),
        quality_lock: Mutex::new(()),
    });
    let server = Server::http(("127.0.0.1", port))
        .map_err(|e| anyhow::anyhow!("Cannot bind engine port: {e}"))?;
    if let Some(addr) = server.server_addr().to_ip() {
        let endpoint = api
            .coordinator
            .config
            .data
            .join("native-relay-endpoint.json");
        atomic_write(&endpoint,json!({"runtime":"rust","instance":api.coordinator.store.owner,"port":addr.port(),"pid":std::process::id()}).to_string())?;
    }
    eprintln!("Native live engine on {}", server.server_addr());
    for request in server.incoming_requests() {
        let api = api.clone();
        thread::spawn(move || handle(api, request));
    }
    Ok(())
}

fn handle(api: Arc<Api>, mut request: Request) {
    let raw = request.url().to_owned();
    let (path, raw_query) = raw.split_once('?').unwrap_or((&raw, ""));
    let method = request.method().clone();
    let config = &api.coordinator.config;
    let local = authorized(
        &request,
        &config.capture_token,
        "X-Local-Capture-Token",
        false,
    );
    let management = authorized(&request, &config.management_token, "Authorization", true);
    if path == crate::personalization::VERSION
        || path.starts_with(&format!("{}/", crate::personalization::VERSION))
    {
        let token = header(&request, "Authorization")
            .and_then(|value| value.strip_prefix("Bearer ").map(str::to_owned));
        let grant = token
            .as_deref()
            .and_then(|value| crate::personalization::authorize(&config.data, value));
        let Some(grant) = grant else {
            let _ = request.respond(reply(
                401,
                json!({"detail":"Personalization authorization required"}),
            ));
            return;
        };
        let route = path
            .strip_prefix(crate::personalization::VERSION)
            .unwrap_or("");
        use crate::personalization as p;
        if let Some((id, action)) = route.strip_prefix("/runs/").and_then(|v| v.split_once('/')) {
            if method == Method::Post && action == "audio-reviews"
                || method == Method::Get && action.starts_with("audio-clips/")
            {
                let result = (|| -> ApiResult<(Option<Vec<u8>>, Value)> {
                    let scope = if method == Method::Post {
                        p::AUDIO_REVIEW
                    } else {
                        p::AUDIO_CLIPS
                    };
                    if !grant.allows(scope) {
                        return Err(fail(403, "Audio permission required"));
                    }
                    if !Regex::new(r"^[a-fA-F0-9-]{8,64}$").unwrap().is_match(id)
                        || !api.coordinator.get(id)?.is_some_and(|v| grant.visible(&v))
                    {
                        return Err(fail(404, "Run not found"));
                    }
                    if method == Method::Post {
                        let body = json_body(&mut request)?;
                        let _lock = api.quality_lock.lock().unwrap();
                        return Ok((
                            None,
                            json!({"task":p::request_review(&config.data,&grant,id,&body)?}),
                        ));
                    }
                    let clip = action.strip_prefix("audio-clips/").unwrap();
                    let bytes = p::clip_bytes(&config.data, id, clip)?
                        .ok_or_else(|| fail(404, "Audio clip unavailable"))?;
                    Ok((Some(bytes), Value::Null))
                })();
                match result {
                    Ok((Some(bytes), _)) => {
                        let _ = request.respond(
                            Response::from_data(bytes)
                                .with_header(
                                    Header::from_bytes("Content-Type", "audio/wav").unwrap(),
                                )
                                .with_header(
                                    Header::from_bytes("Cache-Control", "no-store").unwrap(),
                                ),
                        );
                    }
                    Ok((None, value)) => {
                        let _ = request.respond(reply(200, value));
                    }
                    Err(error) => {
                        let _ = request.respond(reply(error.code, json!({"detail":error.message})));
                    }
                }
                return;
            }
        }
        if method != Method::Get {
            let _ = request.respond(reply(405, json!({"detail":"Method not allowed"})));
            return;
        }
        if route == "/events" {
            if !grant.allows(crate::personalization::PUBLIC)
                && !grant.allows(crate::personalization::PRIVATE)
            {
                let _ = request.respond(reply(
                    403,
                    json!({"detail":"Live transcript permission required"}),
                ));
                return;
            }
            stream_events(
                request,
                crate::personalization::EventReader::new(api.coordinator.clone(), token.unwrap()),
            );
            return;
        }
        let result = personalization_route(&api, route, raw_query, &grant);
        match result {
            Ok(value) => {
                let _ = request.respond(reply(200, value));
            }
            Err(error) => {
                let _ = request.respond(reply(error.code, json!({"detail":error.message})));
            }
        }
        return;
    }
    if method == Method::Get && path == "/" {
        let html = include_str!("dashboard.html")
            .replace("__CAPTURE_LIMIT__", &config.max_captures.to_string());
        let _ =
            request.respond(Response::from_string(html).with_header(
                Header::from_bytes("Content-Type", "text/html; charset=utf-8").unwrap(),
            ));
        return;
    }
    if method == Method::Get && path == "/api/events" {
        let reader = Events {
            api: api.clone(),
            local,
            initial: true,
            previous: HashMap::new(),
            buffer: Cursor::new(Vec::new()),
            heartbeat: Instant::now(),
        };
        stream_events(request, reader);
        return;
    }
    if let Some(callback) = path.strip_prefix("/websub/callback/") {
        respond_websub(&api.auto, request, callback, raw_query, method);
        return;
    }
    let result = route(
        &api,
        &mut request,
        &method,
        path,
        raw_query,
        local,
        management,
    );
    let response = match result {
        Ok((code, value)) => reply(code, value),
        Err(error) => reply(error.code, json!({"detail":error.message})),
    };
    let _ = request.respond(response);
}

pub fn serve_websub(config: Config, port: u16) -> Result<()> {
    let auto =
        Automation::callback_receiver(crate::store::Store::for_callbacks(&config.database)?)?;
    let server = Server::http(("127.0.0.1", port))
        .map_err(|e| anyhow::anyhow!("Cannot bind callback port: {e}"))?;
    if let Some(addr) = server.server_addr().to_ip() {
        atomic_write(
            &config.data.join("native-websub-endpoint.json"),
            json!({"runtime":"rust","pid":std::process::id(),"port":addr.port()}).to_string(),
        )?;
    }
    for request in server.incoming_requests() {
        let auto = auto.clone();
        thread::spawn(move || {
            let raw = request.url().to_owned();
            let (path, raw_query) = raw.split_once('?').unwrap_or((&raw, ""));
            let method = request.method().clone();
            if let Some(callback) = path.strip_prefix("/websub/callback/") {
                respond_websub(&auto, request, callback, raw_query, method);
            } else {
                let _ = request.respond(reply(404, json!({"detail":"Not found"})));
            }
        });
    }
    Ok(())
}

fn respond_websub(
    auto: &Automation,
    mut request: Request,
    callback: &str,
    raw_query: &str,
    method: Method,
) {
    let result = (|| -> ApiResult<(u16, String)> {
        let (channel, id) = callback
            .split_once('/')
            .ok_or_else(|| fail(404, "Callback not found"))?;
        if method == Method::Get {
            let params = query(raw_query)?;
            return Ok(match auto.challenge(channel, id, &params)? {
                Some(value) => (200, value),
                None => (204, String::new()),
            });
        }
        if method != Method::Post {
            return Err(fail(405, "Method not allowed"));
        }
        if header(&request, "Content-Encoding").is_some_and(|v| v != "identity") {
            return Err(fail(415, "Compressed deliveries are not supported"));
        }
        let signature = header(&request, "X-Hub-Signature")
            .ok_or_else(|| fail(401, "One WebSub signature is required"))?;
        let mut body = Vec::new();
        request
            .as_reader()
            .take(1_048_577)
            .read_to_end(&mut body)
            .map_err(|_| fail(400, "Could not read callback"))?;
        if body.len() > 1_048_576 {
            return Err(fail(413, "WebSub delivery too large"));
        }
        auto.deliver(channel, id, &signature, &body)?;
        Ok((204, String::new()))
    })();
    match result {
        Ok((code, body)) => {
            let _ = request.respond(
                Response::from_string(body)
                    .with_status_code(StatusCode(code))
                    .with_header(
                        Header::from_bytes("Content-Type", "text/plain; charset=utf-8").unwrap(),
                    ),
            );
        }
        Err(error) => {
            let _ = request.respond(reply(error.code, json!({"detail":"Callback rejected"})));
        }
    }
}

fn stream_events(request: Request, mut reader: impl Read) {
    // Explicitly flush chunks for low-latency live updates.
    let mut writer = request.into_writer();
    if writer.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nCache-Control: no-cache\r\nX-Accel-Buffering: no\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").and_then(|_|writer.flush()).is_err(){return;}
    let mut buffer = [0u8; 8192];
    while let Ok(count) = reader.read(&mut buffer) {
        if count == 0 {
            let _ = writer.write_all(b"0\r\n\r\n");
            let _ = writer.flush();
            break;
        }
        if write!(writer, "{count:X}\r\n")
            .and_then(|_| writer.write_all(&buffer[..count]))
            .and_then(|_| writer.write_all(b"\r\n"))
            .and_then(|_| writer.flush())
            .is_err()
        {
            break;
        }
    }
}

fn personalization_route(
    api: &Api,
    route: &str,
    raw_query: &str,
    grant: &crate::personalization::Grant,
) -> ApiResult<Value> {
    use crate::personalization as p;
    let c = &api.coordinator;
    let q = query(raw_query)?;
    let param = |name: &str, default: usize| -> ApiResult<usize> {
        q.get(name)
            .map(|value| {
                value
                    .parse::<usize>()
                    .map_err(|_| fail(400, "Invalid pagination"))
            })
            .unwrap_or(Ok(default))
    };
    let offset = param("offset", 0)?;
    let page_limit = || -> ApiResult<usize> {
        let limit = param("limit", 100)?;
        if !(1..=500).contains(&limit) {
            return Err(fail(400, "Invalid list limit"));
        }
        Ok(limit)
    };
    let text_limit = || -> ApiResult<usize> {
        let limit = param("limit", 20000)?;
        if !(1..=100000).contains(&limit) {
            return Err(fail(400, "Invalid transcript limit"));
        }
        Ok(limit)
    };
    let revision = q.get("revision").map(String::as_str);
    if route.is_empty() || route == "/" {
        return Ok(p::capabilities(grant, &c.store.owner));
    }
    if route == "/runs" {
        if !grant.allows(p::PUBLIC) && !grant.allows(p::PRIVATE) {
            return Err(fail(403, "Live transcript permission required"));
        }
        return Ok(p::page(p::runs(c, grant)?, offset, page_limit()?));
    }
    if route == "/automatic-runs" {
        if !grant.allows(p::PUBLIC) {
            return Err(fail(403, "Public transcript permission required"));
        }
        return Ok(p::page(p::automatic_runs(c)?, offset, page_limit()?));
    }
    if route == "/files" {
        if !grant.allows(p::FILES) {
            return Err(fail(403, "File transcript permission required"));
        }
        return Ok(p::page(p::files(&c.config.data), offset, page_limit()?));
    }
    if let Some(id) = route
        .strip_prefix("/files/")
        .and_then(|v| v.strip_suffix("/transcript"))
    {
        if !grant.allows(p::FILES) {
            return Err(fail(403, "File transcript permission required"));
        }
        let (text, format) = p::file_text(&c.config.data, id)
            .map_err(|_| fail(409, "Export is unavailable or changed"))?
            .ok_or_else(|| fail(404, "Transcript not found"))?;
        return p::text_page(id, &text, &format, offset, text_limit()?, revision)
            .ok_or_else(|| fail(409, "Transcript revision changed"));
    }
    if let Some(suffix) = route.strip_prefix("/runs/") {
        let (id, action) = suffix.split_once('/').unwrap_or((suffix, ""));
        if !Regex::new(r"^[a-fA-F0-9-]{8,64}$").unwrap().is_match(id) {
            return Err(fail(404, "Run not found"));
        }
        let run = c
            .get(id)?
            .filter(|v| grant.visible(v))
            .ok_or_else(|| fail(404, "Run not found"))?;
        if action.is_empty() {
            return Ok(p::run_metadata(&run));
        }
        if action == "transcript" {
            let mut page = p::text_page(
                id,
                run["transcript"].as_str().unwrap_or(""),
                "text",
                offset,
                text_limit()?,
                revision,
            )
            .ok_or_else(|| fail(409, "Transcript revision changed"))?;
            page["run"] = p::run_metadata(&run);
            return Ok(page);
        }
        if action == "audio-clips" {
            if !grant.allows(p::AUDIO_CLIPS) {
                return Err(fail(403, "Audio permission required"));
            }
            return Ok(p::page(p::clips(&c.config.data, id), offset, page_limit()?));
        }
        if let Some(request_id) = action.strip_prefix("audio-reviews/") {
            if !grant.allows(p::AUDIO_REVIEW) {
                return Err(fail(403, "Audio review permission required"));
            }
            return Ok(json!({"result":p::review_result(&c.config.data,grant,id,request_id)?}));
        }
        if action == "public-chat" {
            if !grant.allows(p::PRIVATE) || !grant.allows(p::CHAT) {
                return Err(fail(403, "Public chat permission required"));
            }
            let _lock = api.chat_lock.lock().unwrap();
            let items=read_chat(&chat_path(&c.config,&run)?)?.into_iter().map(|item|json!({"time_seconds":item["time_seconds"],"sender":item["sender"],"text":item["text"]})).collect();
            return Ok(p::page(items, offset, page_limit()?));
        }
    }
    Err(fail(404, "Not found"))
}

fn route(
    api: &Api,
    request: &mut Request,
    method: &Method,
    path: &str,
    raw_query: &str,
    local: bool,
    management: bool,
) -> ApiResult<(u16, Value)> {
    let c = &api.coordinator;
    let config = &c.config;
    let auto = &api.auto;
    let get = *method == Method::Get;
    let post = *method == Method::Post;
    let admin = || {
        if management {
            Ok(())
        } else {
            Err(fail(401, "Invalid management credentials"))
        }
    };
    let private = || {
        if local {
            Ok(())
        } else {
            Err(fail(403, "데스크톱 전용 앱 캡처 권한이 필요합니다."))
        }
    };
    let ok = |v| Ok((200, v));
    if get && path == "/openapi.json" {
        return ok(
            json!({"openapi":"3.1.0","info":{"title":"Live Transcript Viewer","version":"1.0.0"},"paths":{"/api/runs/{run_id}":{"get":{}},"/api/runs":{"get":{}}}}),
        );
    }
    if get && path == "/api/asr" {
        return ok(
            json!({"backend":config.backend,"model":if config.backend=="cohere_nano" {"Cohere Transcribe 2 Nano (INT8, CUDA)".into()}else{format!("model `{}` on device `{}`",config.whisper_model,config.whisper_device)},"max_captures":config.max_captures,"runtime":"rust"}),
        );
    }
    if get && path == "/api/asr/options" {
        return ok(json!(c.backend_options()));
    }
    if get && path == "/api/app-inputs" {
        private()?;
        let available = cfg!(windows) && config.capture.is_file();
        return ok(
            json!({"available":available,"detail":if available{"앱과 하위 프로세스의 재생 오디오를 수집합니다."}else{"Windows Rust 캡처 실행 파일을 확인해주세요."},"windows":if available{native::app_windows()?}else{Vec::new()}}),
        );
    }
    if get && path == "/api/runs/active/summary" {
        return ok(json!(c.active(local)));
    }
    if get && path == "/api/runs" {
        let all_history = query(raw_query)?.get("history").is_some_and(|v| v == "all");
        if all_history {
            private()?;
        }
        return ok(json!(c.list_with_history(local, all_history)?));
    }
    if post && path == "/api/runs" {
        let body = json_body(request)?;
        let mut payload: CreateRun = serde_json::from_value(body)?;
        if payload.source_type.as_deref() == Some("windows_app") {
            private()?;
        }
        let auto_id = if let Some(video) = payload.auto_video_id.clone() {
            admin()?;
            let (id, title) = auto.claim(&video)?;
            payload.source_url = Some(format!("https://www.youtube.com/watch?v={video}"));
            payload.title = Some(title);
            payload.start_from_beginning = Some(true);
            Some(id)
        } else {
            None
        };
        return Ok((
            201,
            c.create(payload, auto_id)
                .map_err(|e| fail(409, e.to_string()))?,
        ));
    }
    if get && path == "/api/recovery/jobs" {
        admin()?;
        let jobs = c
            .store
            .pending(config.max_captures)?
            .into_iter()
            .map(|v| json!({"run_id":v["id"],"source_url":v["source_url"]}))
            .collect::<Vec<_>>();
        return ok(json!({"max_captures":config.max_captures,"jobs":jobs}));
    }
    if let Some(suffix) = path.strip_prefix("/api/runs/") {
        let (id, action) = suffix.split_once('/').unwrap_or((suffix, ""));
        if !Regex::new(r"^[a-fA-F0-9-]{8,64}$").unwrap().is_match(id) {
            return Err(fail(404, "Run not found"));
        }
        let run = c.get(id)?.ok_or_else(|| fail(404, "Run not found"))?;
        if action == "chat/events" && post {
            if !authorized(request, &config.chat_token, "Authorization", true) {
                return Err(fail(403, "공개 채팅 연동 권한이 없습니다."));
            }
            if !store::active(&run) {
                return Err(fail(
                    409,
                    "진행 중인 앱 캡처에만 실시간 채팅을 추가할 수 있습니다.",
                ));
            }
            let body = json_body(request)?;
            if body["scope"] != "everyone" || body.as_object().is_none_or(|o| o.len() != 4) {
                return Err(fail(422, "Only explicitly public chat is accepted"));
            }
            let event = validate_chat(&body)?;
            let events = merge_chat(api, &run, vec![event])?;
            return Ok((201, json!({"count":events.len()})));
        }
        if store::private(&run) && !local {
            return Err(fail(404, "Run not found"));
        }
        match (action, get, post) {
            ("", true, _) => return ok(run),
            ("stop", _, true) => return ok(c.stop(id)?),
            ("resume", _, true) => {
                admin()?;
                return ok(c.resume(id).map_err(|e| fail(409, e.to_string()))?);
            }
            ("chat", true, _) => {
                private()?;
                let _lock = api.chat_lock.lock().unwrap();
                return ok(json!(read_chat(&chat_path(config, &run)?)?));
            }
            ("chat/import", _, true) => {
                private()?;
                let body = json_body(request)?;
                let text = body["text"]
                    .as_str()
                    .filter(|s| s.chars().count() <= 2_000_000)
                    .ok_or_else(|| fail(422, "Invalid chat text"))?;
                let offset = body["offset_seconds"].as_i64().unwrap_or(0);
                if !(-86400..=86400).contains(&offset) {
                    return Err(fail(422, "Invalid offset"));
                }
                let parsed = parse_chat(text, offset);
                let count = parsed.len();
                let merged = merge_chat(api, &run, parsed)?;
                return ok(json!({"parsed_count":count,"events":merged}));
            }
            _ => {}
        }
    }
    if path.starts_with("/api/auto/")
        || path.starts_with("/api/channels")
        || path == "/api/discoveries"
    {
        admin()?;
        match (path, method) {
            ("/api/auto/settings", &Method::Get) => return ok(auto.status()?),
            ("/api/auto/settings", &Method::Put) => {
                return ok(auto.configure(&json_body(request)?)?)
            }
            ("/api/auto/jobs", &Method::Get) => return ok(auto.jobs(config.max_captures)?),
            ("/api/auto/videos", &Method::Get) => return ok(json!(auto.history()?)),
            ("/api/channels", &Method::Get) => {
                let status = auto.status()?;
                return ok(
                    json!({"callback_configured":status["callback_configured"],"automatic_transcription_ready":status["execution_ready"],"channels":auto.channels()?}),
                );
            }
            ("/api/channels", &Method::Post) => {
                let body = json_body(request)?;
                let channel = body["channel_id"]
                    .as_str()
                    .ok_or_else(|| fail(422, "Channel ID required"))?;
                return Ok((201, auto.register(channel)?));
            }
            ("/api/discoveries", &Method::Get) => {
                let q = query(raw_query)?;
                let limit = q
                    .get("limit")
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(100);
                if !(1..=500).contains(&limit) {
                    return Err(fail(400, "Invalid discovery limit"));
                }
                return ok(json!(
                    auto.discoveries(q.get("channel_id").map(String::as_str), limit)?
                ));
            }
            _ => {}
        }
        if *method == Method::Delete {
            if let Some(channel) = path.strip_prefix("/api/channels/") {
                return ok(auto.disable(channel)?);
            }
        }
        if post {
            if let Some(video) = path
                .strip_prefix("/api/auto/jobs/")
                .and_then(|s| s.strip_suffix("/stop"))
            {
                let result = auto.cancel(video)?;
                if let Some(id) = result["run_id"].as_str() {
                    let _ = c.stop(id);
                }
                return ok(result);
            }
        }
    }
    Err(fail(404, "Not found"))
}

struct Events {
    api: Arc<Api>,
    local: bool,
    initial: bool,
    previous: HashMap<String, u64>,
    buffer: Cursor<Vec<u8>>,
    heartbeat: Instant,
}
impl Read for Events {
    fn read(&mut self, target: &mut [u8]) -> std::io::Result<usize> {
        loop {
            let count = self.buffer.read(target)?;
            if count > 0 || target.is_empty() {
                return Ok(count);
            }
            let runs = self
                .api
                .coordinator
                .list(self.local)
                .map_err(std::io::Error::other)?;
            let mut message = String::new();
            if self.initial {
                self.initial = false;
                message = format!(
                    "data: {}\n\n",
                    json!({"type":"snapshot","runs":runs,"instance":self.api.coordinator.store.owner})
                );
            } else {
                for run in &runs {
                    let id = run["id"].as_str().unwrap_or("");
                    let seq = run["sequence"].as_u64().unwrap_or(0);
                    if self.previous.get(id) != Some(&seq) {
                        message.push_str(&format!(
                            "id: {id}:{seq}\ndata: {}\n\n",
                            json!({"type":"run","run":run,"instance":self.api.coordinator.store.owner})
                        ));
                    }
                }
            }
            self.previous = runs
                .iter()
                .filter_map(|r| {
                    Some((
                        r["id"].as_str()?.to_owned(),
                        r["sequence"].as_u64().unwrap_or(0),
                    ))
                })
                .collect();
            if message.is_empty() && self.heartbeat.elapsed() >= Duration::from_secs(10) {
                message = ": keep-alive\n\n".into();
            }
            if !message.is_empty() {
                self.heartbeat = Instant::now();
                self.buffer = Cursor::new(message.into_bytes());
            } else {
                thread::sleep(Duration::from_millis(500));
            }
        }
    }
}

fn chat_path(config: &Config, run: &Value) -> ApiResult<PathBuf> {
    if !store::private(run) || run["capture_started_at"].is_null() {
        return Err(fail(409, "앱 캡처 시작 후 공개 채팅을 가져올 수 있습니다."));
    }
    Ok(config
        .knowledge
        .join("local-app")
        .join(
            run["id"]
                .as_str()
                .ok_or_else(|| fail(404, "Run not found"))?,
        )
        .join("public-chat.json"))
}
fn read_chat(path: &std::path::Path) -> Result<Vec<Value>> {
    if !path.is_file() {
        Ok(Vec::new())
    } else {
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    }
}
fn validate_chat(body: &Value) -> ApiResult<Value> {
    let time = body["time_seconds"]
        .as_f64()
        .filter(|n| n.is_finite() && *n >= 0.0 && *n <= 360000.0)
        .ok_or_else(|| fail(422, "Invalid chat time"))?;
    let sender = body["sender"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= 200)
        .ok_or_else(|| fail(422, "Invalid chat sender"))?;
    let text = body["text"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.chars().count() <= 8000)
        .ok_or_else(|| fail(422, "Invalid chat text"))?;
    Ok(json!({"time_seconds":time,"sender":sender,"text":text}))
}
fn merge_chat(api: &Api, run: &Value, events: Vec<Value>) -> ApiResult<Vec<Value>> {
    let _lock = api.chat_lock.lock().unwrap();
    let path = chat_path(&api.coordinator.config, run)?;
    let mut current = read_chat(&path)?;
    for event in events {
        if !current.iter().any(|v| {
            v["time_seconds"].as_f64() == event["time_seconds"].as_f64()
                && v["sender"] == event["sender"]
                && v["text"] == event["text"]
        }) {
            current.push(event);
        }
    }
    if current.len() > 5000 {
        return Err(fail(
            400,
            "공개 채팅은 작업별 5000개까지 가져올 수 있습니다.",
        ));
    }
    current.sort_by(|a, b| {
        a["time_seconds"]
            .as_f64()
            .unwrap_or(0.0)
            .total_cmp(&b["time_seconds"].as_f64().unwrap_or(0.0))
    });
    atomic_write(&path, serde_json::to_vec(&current)?)?;
    Ok(current)
}
fn parse_chat(text: &str, offset: i64) -> Vec<Value> {
    let header=Regex::new(r"(?i)^(\d{1,3}):([0-5]\d):([0-5]\d(?:\.\d{1,3})?)[ \t]+From[ \t]+(.+?)[ \t]+to[ \t]+([^:\t\r\n]+):[ \t]*(.*)$").unwrap();
    let boundary =
        Regex::new(r"(?i)^\s*(?:\d{1,3}:\d{2}:\d{2}(?:\.\d+)?(?:\s|$)|From\s+.+?:)").unwrap();
    let mut current: Option<Value> = None;
    let mut result = Vec::new();
    let finish = |current: &mut Option<Value>, result: &mut Vec<Value>| {
        if let Some(v) = current.take() {
            if v["time_seconds"].as_f64().unwrap_or(-1.0) >= 0.0
                && !v["text"].as_str().unwrap_or("").trim().is_empty()
            {
                result.push(v);
            }
        }
    };
    for line in text.trim_start_matches('\u{feff}').lines() {
        if let Some(m) = header.captures(line) {
            finish(&mut current, &mut result);
            if m[5].trim().eq_ignore_ascii_case("everyone")
                && !m[4].to_lowercase().contains("(direct message)")
            {
                let time = m[1].parse::<f64>().unwrap_or(0.0) * 3600.0
                    + m[2].parse::<f64>().unwrap_or(0.0) * 60.0
                    + m[3].parse::<f64>().unwrap_or(0.0)
                    + offset as f64;
                current = Some(
                    json!({"time_seconds":time,"sender":m[4].trim().chars().take(200).collect::<String>(),"text":m[6].trim().chars().take(8000).collect::<String>()}),
                );
            }
        } else if boundary.is_match(line) {
            finish(&mut current, &mut result);
        } else if line.starts_with('\t') {
            if let Some(v) = current.as_mut() {
                let text = format!("{}\n{}", v["text"].as_str().unwrap_or(""), line.trim());
                v["text"] = json!(text.chars().take(8000).collect::<String>());
            }
        } else if !line.trim().is_empty() {
            finish(&mut current, &mut result);
        }
    }
    finish(&mut current, &mut result);
    result
}
