// Recovery uses the same file/live admission gate as a normal transcription.
function createRecoveryManager({
  liveService,
  startRun,
  isClosing = () => false,
  onLog = () => {},
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval
}) {
  let running = false;
  let generation = 0;
  let timer = null;
  let inFlight = false;
  let nextAttempt = 0;

  async function tick() {
    if (!running || isClosing() || inFlight || Date.now() < nextAttempt) return;
    const startedGeneration = generation;
    const isCurrent = () => running && generation === startedGeneration && !isClosing();
    inFlight = true;
    let needsRetry = false;
    try {
      const { jobs, max_captures } = await liveService.listRecoveryJobs();
      const limit = Number.isInteger(max_captures) && max_captures > 0 ? max_captures : 2;
      const runIds = new Set(jobs.slice(0, limit).map(job => job.run_id));
      for (const runId of runIds) {
        if (!isCurrent()) break;
        try {
          await startRun({ resume_run_id: runId });
        } catch {
          // An occupied source can block one job while another is ready.
          needsRetry = true;
        }
      }
    } catch {
      needsRetry = true;
    } finally {
      inFlight = false;
      if (needsRetry && isCurrent()) {
        nextAttempt = Date.now() + 30_000;
        onLog('중단된 전사 이어받기를 기다리고 있습니다. 파일 전사·엔진 상태를 확인합니다.');
      }
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      generation += 1;
      nextAttempt = 0;
      timer = setIntervalImpl(() => void tick(), 3000);
      timer?.unref?.();
      void tick();
    },
    stop() {
      running = false;
      if (timer !== null) clearIntervalImpl(timer);
      timer = null;
    },
    tick
  };
}
module.exports = { createRecoveryManager };
