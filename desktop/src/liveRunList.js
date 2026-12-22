export const ACTIVE_RUN_STATES = new Set([
  "queued", "probing", "capturing", "transcribing", "draining", "reconnecting", "stopping"
]);

export function isEmptyFailedRun(run) {
  return run.status === "failed"
    && run.source_type !== "windows_app"
    && Number(run.captured_seconds || 0) === 0
    && Number(run.chunk_count || 0) === 0
    && !String(run.transcript || "").trim()
    && !run.transcript_path;
}

export function visibleLiveRuns(runs, { showEmptyFailures = false } = {}) {
  return runs
    .filter((run) => showEmptyFailures || !isEmptyFailedRun(run))
    .sort((left, right) => {
      const activeFirst = Number(ACTIVE_RUN_STATES.has(right.status))
        - Number(ACTIVE_RUN_STATES.has(left.status));
      return activeFirst || (Date.parse(right.created_at) || 0) - (Date.parse(left.created_at) || 0);
    });
}
