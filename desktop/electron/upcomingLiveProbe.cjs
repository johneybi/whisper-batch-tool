const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { resolveLiveProjectRoot, validateLiveRunPayload } = require("./liveService.cjs");

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const PROBE_TIMEOUT_MS = 10000;

function youtubeVideoId(sourceUrl) {
  let url;
  try {
    url = new URL(sourceUrl);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, "");
  const [, route, segment] = url.pathname.split("/");
  let id;
  if (host === "youtu.be") {
    id = route;
  } else if (host === "youtube.com" || host === "m.youtube.com") {
    if (route === "watch") id = url.searchParams.get("v");
    if (["live", "embed", "shorts", "v"].includes(route)) id = segment;
  }
  return VIDEO_ID.test(id) ? id : null;
}

function createUpcomingLiveProbe({
  projectRoot = resolveLiveProjectRoot(),
  platform = process.platform,
  env = process.env,
  existsSync = fs.existsSync,
  execFileImpl = promisify(execFile),
  timeoutMs = PROBE_TIMEOUT_MS
} = {}) {
  const executable = platform === "win32" ? "youtube-source.exe" : "youtube-source";
  const nativeBinary = env.NATIVE_YOUTUBE_BINARY || path.join(projectRoot, "..", "native-engine", "runtime", executable);

  return async function probeUpcomingLive(sourceUrl, { signal } = {}) {
    const { source_url: validatedUrl } = validateLiveRunPayload({ source_url: sourceUrl });
    const url = new URL(validatedUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("방송 상태 확인에 올바른 YouTube URL이 필요합니다.");
    }

    if (!existsSync(nativeBinary)) throw new Error("Rust YouTube 수집 실행 파일을 찾을 수 없습니다.");
    const expectedId = youtubeVideoId(validatedUrl);
    const target = expectedId ? `https://www.youtube.com/watch?v=${expectedId}` : url.href;
    let stdout;
    try {
      ({ stdout } = await execFileImpl(nativeBinary, [
        "probe", target
      ], { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true, env, signal }));
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error.code === "ENOENT") throw new Error("Rust YouTube 수집 실행 파일을 찾을 수 없습니다.");
      if (error.killed) throw new Error("방송 상태 확인 시간이 초과되었습니다.");
      throw new Error("Rust YouTube 수집기가 방송 상태를 확인하지 못했습니다.");
    }

    const metadata = JSON.parse(stdout);
    const isLive = metadata?.live_status == null ? metadata?.is_live === true : metadata.live_status === "is_live";
    if (!isLive || typeof metadata.id !== "string" || !VIDEO_ID.test(metadata.id)
      || (expectedId && metadata.id !== expectedId)) return null;
    return metadata.id;
  };
}

module.exports = { createUpcomingLiveProbe, youtubeVideoId };
