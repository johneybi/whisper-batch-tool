const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { nativePaths, nativeEnvironment } = require("./nativeRuntime.cjs");

const DEFAULT_LIVE_PORT = 8765;
const ACTIVE_RUN_STATES = new Set([
  "queued", "probing", "capturing", "transcribing", "draining", "reconnecting", "stopping"
]);

function probeLocalPort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE" || (port !== 0 && error.code === "EACCES")) {
        resolve(null);
        return;
      }
      reject(error);
    });
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      const address = server.address();
      const availablePort = address && typeof address === "object" ? address.port : null;
      server.close((error) => error ? reject(error) : resolve(availablePort));
    });
  });
}

async function findAvailableLocalPort(preferredPort) {
  const preferred = await probeLocalPort(preferredPort);
  if (preferred !== null) return preferred;

  const fallback = await probeLocalPort(0);
  if (fallback === null) throw new Error("Could not find an available local port for the live transcription service.");
  return fallback;
}

function resolveLiveProjectRoot() {
  return path.resolve(__dirname, "..", "..", "services", "live-engine");
}

function validateLiveRunPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Live transcription payload must be an object.");
  }
  const backend = value.asr_backend;
  if (backend !== undefined && !["whisper", "cohere_nano"].includes(backend)) {
    throw new Error("지원하지 않는 전사 엔진입니다.");
  }
  const chunkSeconds = Number(value.chunk_seconds ?? 30);
  if (!Number.isInteger(chunkSeconds) || chunkSeconds < 10 || chunkSeconds > 600) {
    throw new Error("Chunk length must be an integer between 10 and 600 seconds.");
  }
  const title = String(value.title || "").trim();
  if (title.length > 200) throw new Error("Live transcription title is too long.");
  if (value.source_type === "windows_app") {
    const input = value.app_input;
    if (!input || !Number.isInteger(input.pid) || input.pid <= 0 || input.pid > 0xffffffff
      || typeof input.window_id !== "string" || !/^[1-9]\d{0,19}$/.test(input.window_id)
      || typeof input.process_started !== "string" || !/^[1-9]\d{0,19}$/.test(input.process_started)) {
      throw new Error("목록에서 유효한 앱 창을 선택하세요.");
    }
    if (value.auto_video_id !== undefined || value.source_url) throw new Error("앱 입력에 YouTube URL을 사용할 수 없습니다.");
    const { record_audio = false, record_video = false, transcribe = true } = value;
    if (![record_audio, record_video, transcribe].every(item => typeof item === "boolean")
      || !(record_audio || record_video || transcribe)) throw new Error("녹화 또는 실시간 전사를 선택하세요.");
    return { source_type: "windows_app", app_input: { pid: input.pid, window_id: input.window_id, process_started: input.process_started },
      title: title || null, chunk_seconds: chunkSeconds, start_from_beginning: false, record_audio, record_video, transcribe,
      ...(backend !== undefined ? { asr_backend: backend } : {}) };
  }
  if (value.source_type !== undefined && value.source_type !== "youtube") throw new Error("지원하지 않는 입력입니다.");
  const sourceUrl = String(value.source_url || "").trim();
  let parsed;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    throw new Error("A valid YouTube URL is required.");
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (!["youtube.com", "m.youtube.com", "youtu.be"].includes(hostname)) {
    throw new Error("Only YouTube URLs are supported for live transcription.");
  }
  const result = {
    source_url: sourceUrl,
    title: title || null,
    chunk_seconds: chunkSeconds,
    start_from_beginning: Boolean(value.start_from_beginning)
  };
  if (backend !== undefined) result.asr_backend = backend;
  if (value.auto_video_id !== undefined) {
    if (typeof value.auto_video_id !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(value.auto_video_id)) {
      throw new Error("Invalid automatic video ID.");
    }
    result.auto_video_id = value.auto_video_id;
  }
  return result;
}

function createLiveServiceManager({
  env = process.env,
  platform = process.platform,
  existsSync = fs.existsSync,
  spawnImpl = spawn,
  fetchImpl = global.fetch,
  port = Number(env.WHISPER_LIVE_PORT || DEFAULT_LIVE_PORT),
  findAvailablePortImpl = findAvailableLocalPort,
  getAutomationConfig = () => ({
    enabled: ["1", "true"].includes(String(env.WHISPER_AUTO_TRANSCRIBE || "").toLowerCase()),
    public_base_url: String(env.WEBSUB_PUBLIC_BASE_URL || "").trim(),
    api_key: String(env.YOUTUBE_API_KEY || "").trim(),
    management_token: String(env.WEBSUB_MANAGEMENT_TOKEN || "").trim()
  }),
  onLog = () => undefined
} = {}) {
  const projectRoot = resolveLiveProjectRoot();
  let servicePort = port;
  let baseUrl = `http://127.0.0.1:${servicePort}`;
  let child = null;
  let ownsService = false;
  let initializing = null;
  let asrDetails = null;
  let closing = false;
  let paused = false;
  const localCaptureToken = randomBytes(32).toString("hex");
  const pausedMessage = "실시간 엔진이 중지되었습니다. 시스템 트레이에서 엔진을 시작하세요.";

  function assertOpen() {
    if (closing) throw new Error("The live transcription service is shutting down.");
    if (paused) throw new Error(pausedMessage);
  }

  function projectPaths() {
    return {
      ...nativePaths(path.resolve(projectRoot, "..", ".."), env, platform),
      data: projectRoot ? path.join(projectRoot, "data") : "",
      knowledge: projectRoot ? path.join(projectRoot, "data", "knowledge") : "",
      models: projectRoot ? path.join(projectRoot, "data", "models") : ""
    };
  }

  async function request(endpoint, options = {}) {
    if (typeof fetchImpl !== "function") throw new Error("This Electron runtime does not provide fetch.");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 5000);
    try {
      const { timeoutMs: _timeoutMs, ...fetchOptions } = options;
      const response = await fetchImpl(`${baseUrl}${endpoint}`, {
        ...fetchOptions,
        signal: controller.signal,
        headers: {
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...(ownsService ? { "X-Local-Capture-Token": localCaptureToken } : {}),
          ...(options.headers || {})
        }
      });
      const text = await response.text();
      const payload = text ? JSON.parse(text) : null;
      if (!response.ok) {
        const error = new Error(typeof payload?.detail === "string" ? payload.detail : `Live service request failed (${response.status}).`);
        error.statusCode = response.status;
        throw error;
      }
      return payload;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function activeRuns() {
    let runs;
    try {
      runs = await request("/api/runs/active/summary", { timeoutMs: 1500 });
    } catch (error) {
      if (error.statusCode !== 404) throw error;
    }
    // An already-running engine can predate the compact endpoint.
    if (!Array.isArray(runs)) runs = await request("/api/runs", { timeoutMs: 1500 });
    if (!Array.isArray(runs)) throw new Error("Invalid live service response.");
    return runs.filter(run => ACTIVE_RUN_STATES.has(run.status))
      .map(({ id, status, title }) => ({ id, status, title }));
  }

  async function getStatus() {
    if (paused) return { state: child ? "stopping" : "paused", runs: [] };
    try {
      const runs = await activeRuns();
      return { state: "running", owned: ownsService, runs };
    } catch {
      if (initializing) return { state: "starting", runs: [] };
      return { state: child ? "unresponsive" : "offline", runs: [] };
    }
  }

  async function isRunning() {
    try {
      await activeRuns();
      return true;
    } catch {
      return false;
    }
  }

  async function engineDetails() {
    if (ownsService && asrDetails) return { asr: asrDetails };
    try {
      const details = await request("/api/asr", { timeoutMs: 1000 });
      if (details && typeof details.backend === "string") {
        asrDetails = details;
        return { asr: details };
      }
    } catch { /* An attached older engine may not expose its model. */ }
    return {};
  }

  function readiness() {
    if (paused) return { ready: false, running: false, paused: true, detail: pausedMessage, projectRoot };
    const paths = projectPaths();
    if (!projectRoot) return { ready: false, detail: "Live engine root is not configured.", projectRoot };
    if (!existsSync(paths.executable)) return { ready: false, detail: `Rust live engine is missing: ${paths.executable}. Run services\\native-engine\\build.ps1 first.`, projectRoot };
    return { ready: true, detail: "Rust live transcription runtime is ready.", projectRoot };
  }

  async function initialize() {
    assertOpen();
    if (initializing) return initializing;
    initializing = initializeService();
    try {
      return await initializing;
    } finally {
      initializing = null;
    }
  }

  async function initializeService() {
    const alreadyRunning = await isRunning();
    assertOpen();
    if (alreadyRunning) {
      const details = await engineDetails();
      if (ownsService || details.asr?.runtime === "rust") return { ready: true, running: true, attached: !ownsService, projectRoot, baseUrl, ...details };
      onLog("기존 라이브 서비스와 별도로 Rust 엔진을 시작합니다.");
    }
    const state = readiness();
    if (!state.ready) return { ...state, running: false, baseUrl };
    if (child) return { ready: true, running: false, starting: true, projectRoot, baseUrl };

    const paths = projectPaths();
    asrDetails = null;
    const previousPort = servicePort;
    servicePort = await findAvailablePortImpl(servicePort);
    assertOpen();
    baseUrl = `http://127.0.0.1:${servicePort}`;
    if (servicePort !== previousPort) {
      onLog(`Live service port ${previousPort} is unavailable; using ${servicePort}.`);
    }

    const automation = getAutomationConfig();
    const serviceEnv = {
      ...nativeEnvironment(path.resolve(projectRoot, "..", ".."), env, platform),
      WHISPER_AUTO_TRANSCRIBE: automation.enabled ? "1" : "0",
      WHISPER_LOCAL_CAPTURE_TOKEN: localCaptureToken,
      WEBSUB_PUBLIC_BASE_URL: automation.public_base_url,
      YOUTUBE_API_KEY: automation.api_key,
      WEBSUB_MANAGEMENT_TOKEN: automation.management_token,
      DATA_DIR: paths.data,
      DATABASE_PATH: path.join(paths.data, "app.db"),
      KNOWLEDGE_DIR: paths.knowledge,
      MODEL_CACHE_DIR: paths.models,
      TRANSCRIBER_MODE: "local_whisper",
      ASR_BACKEND: env.WHISPER_LIVE_ASR_BACKEND || (platform === "win32" &&
        !env.WHISPER_LIVE_MODEL && !env.WHISPER_LIVE_COMPUTE_TYPE && env.WHISPER_LIVE_DEVICE !== "cpu" &&
        (existsSync(path.join(paths.models, "cohere-nano-onnx", ".native-cuda-ready")) ||
          existsSync(path.join(paths.models, "cohere-nano-onnx", ".cuda-ready"))) ? "cohere_nano" : "whisper"),
      LIVE_MAX_CAPTURES: env.WHISPER_LIVE_MAX_CAPTURES || "3",
      ROLLING_CHUNK_SECONDS: "30",
      ROLLING_CAPTURE_RETRIES: "3",
      ROLLING_RETRY_SECONDS: "10",
      STREAMLINK_QUALITY: "best",
      WHISPER_MODEL: env.WHISPER_LIVE_MODEL || "large-v3-turbo",
      WHISPER_LANGUAGE: env.WHISPER_LIVE_LANGUAGE || "ko",
      WHISPER_BEAM_SIZE: "5",
      WHISPER_DEVICE: env.WHISPER_LIVE_DEVICE || "cuda",
      WHISPER_COMPUTE_TYPE: env.WHISPER_LIVE_COMPUTE_TYPE || "float16",
      HF_HUB_DISABLE_SYMLINKS_WARNING: "1"
    };
    child = spawnImpl(paths.executable, [
      "serve", "--port", String(servicePort)
    ], {
      cwd: projectRoot,
      env: serviceEnv,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    ownsService = true;
    child.stdout?.on("data", (chunk) => {
      const log = String(chunk).trim().split(/\r?\n/)
        .filter(line => !line.includes("GET /api/runs/active/summary ")).join("\n");
      if (log) onLog(log);
    });
    child.stderr?.on("data", (chunk) => onLog(String(chunk).trim()));
    const started = child;
    child.on("error", (error) => {
      onLog(`실시간 엔진 오류 · ${error.message}`);
      if (child === started && !started.pid) {
        child = null;
        ownsService = false;
      }
    });
    child.on("exit", (code) => {
      if (child !== started) return;
      onLog(`Live service exited${code == null ? "" : ` with code ${code}`}.`);
      child = null;
      ownsService = false;
    });
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const running = await isRunning();
      assertOpen();
      if (running) return { ready: true, running: true, attached: false, projectRoot, baseUrl, ...await engineDetails() };
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    shutdown();
    throw new Error("Live transcription service did not become ready.");
  }

  async function listRuns(includeHistory = false) {
    const state = await initialize();
    if (!state.ready) throw new Error(state.detail);
    return request(includeHistory && ownsService ? "/api/runs?history=all" : "/api/runs", { timeoutMs: includeHistory ? 30000 : 5000 });
  }

  async function createRun(payload) {
    if (payload?.resume_run_id !== undefined) {
      if (typeof payload.resume_run_id !== 'string' || !/^[a-f0-9-]{8,64}$/i.test(payload.resume_run_id)) throw new Error('Invalid resume run ID.');
      return managementRequest(`/api/runs/${payload.resume_run_id}/resume`, {method:'POST',timeoutMs:15000});
    }
    const safePayload = validateLiveRunPayload(payload);
    const state = await initialize();
    if (!state.ready) throw new Error(state.detail);
    assertOpen();
    if (safePayload.source_type === "windows_app" && !ownsService) {
      throw new Error("앱 캡처는 이 데스크톱에서 시작한 엔진에서만 사용할 수 있습니다.");
    }
    if (safePayload.asr_backend && !ownsService) {
      const options = await request("/api/asr/options", { timeoutMs: 30000 }).catch(() => null);
      const engine = options?.find?.(item => item.backend === safePayload.asr_backend);
      if (!engine?.available) throw new Error(engine?.detail || "연결된 실시간 엔진에서 모델 선택을 사용할 수 없습니다.");
    }
    return request("/api/runs", { method: "POST", body: JSON.stringify(safePayload),
      ...((safePayload.asr_backend || safePayload.source_type === "windows_app") ? { timeoutMs: 30000 } : {}),
      ...(safePayload.auto_video_id ? { headers: managementHeaders() } : {}) });
  }

  async function listAsrOptions() {
    const state = await initialize();
    if (!state.ready) throw new Error(state.detail);
    return request("/api/asr/options", { timeoutMs: 30000 });
  }

  async function localRequest(endpoint, options = {}) {
    const state = await initialize();
    if (!state.ready) throw new Error(state.detail);
    if (!ownsService) throw new Error("앱 캡처는 이 데스크톱에서 시작한 엔진에서만 사용할 수 있습니다.");
    return request(endpoint, options);
  }

  function localRunEndpoint(runId) {
    if (typeof runId !== "string" || !/^[a-f0-9]{12}$/i.test(runId)) throw new Error("Invalid local run ID.");
    return `/api/runs/${runId}`;
  }

  function listAppInputs() { return localRequest("/api/app-inputs"); }
  function getChat(runId) { return localRequest(`${localRunEndpoint(runId)}/chat`); }
  function importChat(runId, text, offsetSeconds) {
    if (typeof text !== "string" || text.length > 2_000_000 || !Number.isInteger(offsetSeconds) || Math.abs(offsetSeconds) > 86400) {
      throw new Error("채팅 파일 또는 시간 보정값을 확인해주세요.");
    }
    return localRequest(`${localRunEndpoint(runId)}/chat/import`, { method: "POST", body: JSON.stringify({ text, offset_seconds: offsetSeconds }), timeoutMs: 30000 });
  }
  async function localRecordingDirectory(runId) {
    const run = await localRequest(localRunEndpoint(runId));
    if (run.source_type !== "windows_app") throw new Error("앱 캡처 기록을 선택하세요.");
    return path.join(projectPaths().knowledge, "local-app", runId);
  }

  function managementHeaders() {
    const token = String(getAutomationConfig().management_token || "").trim();
    if (token.length < 32) throw new Error("Automatic transcription management token is not configured.");
    return { Authorization: `Bearer ${token}` };
  }

  async function listAutoJobs() {
    const headers = managementHeaders();
    const state = await initialize();
    if (!state.ready) throw new Error(state.detail);
    return request("/api/auto/jobs", { headers });
  }

  async function managementRequest(endpoint, options = {}) {
    const headers = managementHeaders();
    const state = await initialize();
    if (!state.ready) throw new Error(state.detail);
    assertOpen();
    return request(endpoint, { ...options, headers });
  }

  async function getAutomationSettings() {
    return managementRequest("/api/auto/settings");
  }

  async function configureAutomation(config) {
    return managementRequest("/api/auto/settings", { method: "PUT", timeoutMs: 30000,
      body: JSON.stringify({ enabled: config.enabled, public_base_url: config.public_base_url, api_key: config.api_key }) });
  }

  async function listChannels() {
    return managementRequest("/api/channels");
  }

  async function listAutomaticVideos() {
    return managementRequest("/api/auto/videos");
  }

  async function listRecoveryJobs() {
    return managementRequest('/api/recovery/jobs');
  }

  function canonicalChannel(value) {
    if (typeof value !== "string" || !/^UC[A-Za-z0-9_-]{22}$/.test(value.trim())) {
      throw new Error("UC로 시작하는 24자리 YouTube 채널 ID를 입력해주세요.");
    }
    return value.trim();
  }

  async function registerChannel(channelId) {
    return managementRequest("/api/channels", { method: "POST", timeoutMs: 15000,
      body: JSON.stringify({ channel_id: canonicalChannel(channelId) }) });
  }

  async function disableChannel(channelId) {
    return managementRequest(`/api/channels/${canonicalChannel(channelId)}`, { method: "DELETE", timeoutMs: 15000 });
  }

  async function stopAutomaticVideo(videoId) {
    if (typeof videoId !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error("올바른 영상 ID가 필요합니다.");
    return managementRequest(`/api/auto/jobs/${videoId}/stop`, { method: "POST" });
  }

  async function stopRun(runId) {
    const safeRunId = String(runId || "").trim();
    if (!/^[a-f0-9-]{8,64}$/i.test(safeRunId)) throw new Error("Invalid live run ID.");
    // Late accepted requests may need stopping during shutdown. Contact the
    // existing backend directly then; never spawn another process for cleanup.
    if (!closing) {
      const state = await initialize();
      if (!state.ready) throw new Error(state.detail);
    }
    return request(`/api/runs/${safeRunId}/stop`, { method: "POST" });
  }

  async function hasActiveRuns() {
    const status = await getStatus();
    return status.runs.length > 0 || status.state === "unresponsive";
  }

  async function pause(isStartingRun) {
    assertOpen();
    const ownedChild = child;
    if (!ownedChild || !ownsService) throw new Error("소록이 실행한 엔진만 중지할 수 있습니다.");
    const runs = await activeRuns();
    assertOpen();
    if (child !== ownedChild || initializing || runs.length || isStartingRun()) {
      throw new Error("실시간 작업 상태가 바뀌었습니다. 전사가 끝난 뒤 다시 시도하세요.");
    }
    if (!ownedChild.kill()) throw new Error("엔진을 중지하지 못했습니다.");
    paused = true;
  }

  async function resume() {
    if (paused && child) throw new Error("실시간 엔진이 종료되는 중입니다.");
    const wasPaused = paused;
    paused = false;
    try {
      const state = await initialize();
      if (!state.running) paused = wasPaused;
      return state;
    } catch (error) {
      paused = wasPaused;
      throw error;
    }
  }

  function shutdown({ permanent = false } = {}) {
    if (permanent) closing = true;
    if (child && ownsService) child.kill();
    child = null;
    ownsService = false;
  }

  return { createRun, getStatus, hasActiveRuns, initialize, listAutoJobs, listRuns, listRecoveryJobs, pause, resume, readiness, shutdown, stopRun,
    listAsrOptions, listAppInputs, getChat, importChat, localRecordingDirectory,
    get paused() { return paused; },
    getAutomationSettings, configureAutomation, listChannels, listAutomaticVideos,
    registerChannel, disableChannel, stopAutomaticVideo };
}

module.exports = {
  ACTIVE_RUN_STATES,
  createLiveServiceManager,
  findAvailableLocalPort,
  resolveLiveProjectRoot,
  validateLiveRunPayload
};
