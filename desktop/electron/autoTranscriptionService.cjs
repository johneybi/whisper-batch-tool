const ERROR_LOG_INTERVAL_MS = 30000;
const RETRY_MESSAGE = "Automatic transcription is temporarily unavailable; retrying later.";
const STOP_MESSAGE = "Could not stop an automatic transcription run accepted after the manager stopped.";

function createAutoTranscriptionManager({
  liveService,
  startRun,
  isClosing = () => false,
  onLog = () => {},
  intervalMs = 3000,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval
} = {}) {
  if (typeof liveService?.listAutoJobs !== "function" || typeof liveService?.stopRun !== "function") {
    throw new TypeError("A live service with automatic job listing and run stopping is required.");
  }
  if (typeof startRun !== "function") {
    throw new TypeError("An automatic transcription start callback is required.");
  }

  let running = false;
  let generation = 0;
  let timer = null;
  let inFlight = null;
  const lastErrorLogs = new Map();

  function isCurrent(tickGeneration) {
    return running && tickGeneration === generation && !isClosing();
  }

  function logError(message) {
    const now = Date.now();
    const previous = lastErrorLogs.get(message);
    if (previous !== undefined && now >= previous && now - previous < ERROR_LOG_INTERVAL_MS) return;
    lastErrorLogs.set(message, now);
    // Logging must not interfere with cleanup or reject a timer callback.
    try { onLog(message); } catch {}
  }

  async function stopLateRun(run) {
    try {
      if (typeof run?.id !== "string" || !run.id.trim()) throw new Error("Missing accepted run ID.");
      // A stale submission still needs cleanup, including during app shutdown.
      await liveService.stopRun(run.id);
    } catch {
      logError(STOP_MESSAGE);
    }
  }

  async function checkJobs(tickGeneration) {
    try {
      if (!isCurrent(tickGeneration)) return;
      const response = await liveService.listAutoJobs();
      if (!isCurrent(tickGeneration)) return;
      if (!Array.isArray(response?.jobs)) throw new Error("Invalid automatic job list.");

      // The backend returns pending durable jobs already confirmed to be live.
      const limit = Number.isInteger(response.max_captures) && response.max_captures > 0 ? response.max_captures : 2;
      for (const job of response.jobs.slice(0, limit)) {
        if (!isCurrent(tickGeneration)) return;
        try {
          const run = await startRun({
            source_url: job.source_url,
            title: job.title,
            chunk_seconds: 30,
            start_from_beginning: true,
            auto_video_id: job.video_id
          });
          if (!isCurrent(tickGeneration)) {
            await stopLateRun(run);
            return;
          }
          if (typeof run?.id !== "string" || !run.id.trim()) throw new Error("Missing accepted run ID.");
        } catch (error) {
          if (!isCurrent(tickGeneration)) return;
          if (error?.statusCode === 409 && ["busy", "file-transcription"].includes(error.reason)) return;
          logError(RETRY_MESSAGE);
        }
      }
    } catch {
      if (isCurrent(tickGeneration)) logError(RETRY_MESSAGE);
    }
  }

  async function tick() {
    if (!running || isClosing()) return;
    if (inFlight) return inFlight;
    const tickGeneration = generation;
    // Reserve before invoking injected callbacks, even if they reenter tick().
    inFlight = Promise.resolve().then(() => checkJobs(tickGeneration));
    try {
      await inFlight;
    } finally {
      // stop()/start() retain this lock until listing, submission and cleanup settle.
      inFlight = null;
    }
  }

  function launchTick(tickGeneration) {
    if (!isCurrent(tickGeneration)) return;
    void tick().catch(() => {
      if (isCurrent(tickGeneration)) logError(RETRY_MESSAGE);
    });
  }

  function start() {
    if (running || isClosing()) return;
    running = true;
    generation += 1;
    const tickGeneration = generation;
    timer = setIntervalImpl(() => launchTick(tickGeneration), intervalMs);
    timer?.unref?.();
    launchTick(tickGeneration);
  }

  function stop() {
    running = false;
    generation += 1;
    if (timer !== null) {
      clearIntervalImpl(timer);
      timer = null;
    }
  }

  return { start, stop, tick };
}

module.exports = { createAutoTranscriptionManager };
