import assert from "node:assert/strict";
import test from "node:test";
import { isEmptyFailedRun, visibleLiveRuns } from "./liveRunList.js";

const emptyFailure = { id: "retry", status: "failed", captured_seconds: 0, chunk_count: 0, transcript: "", transcript_path: null, created_at: "2026-10-08T11:00:00+09:00" };

test("empty failures are hidden without removing source records", () => {
  const runs = [emptyFailure, { id: "active", status: "transcribing" }];
  assert.deepEqual(visibleLiveRuns(runs).map((run) => run.id), ["active"]);
  assert.equal(runs.length, 2);
  assert.equal(runs[0], emptyFailure);
});

test("active work comes before newer terminal runs, including when failures are shown", () => {
  const active = { id: "active", status: "transcribing", created_at: "2026-10-08T08:00:00+09:00" };
  const completed = { id: "done", status: "completed", created_at: "2026-10-08T10:00:00+09:00" };
  assert.deepEqual(visibleLiveRuns([emptyFailure, completed, active], { showEmptyFailures: true }).map((run) => run.id), ["active", "retry", "done"]);
});

test("failures with any result or saved output remain visible", () => {
  for (const fields of [{ captured_seconds: 1 }, { chunk_count: 1 }, { transcript: "partial" }, { transcript_path: "saved.txt" }]) {
    assert.equal(isEmptyFailedRun({ ...emptyFailure, ...fields }), false);
  }
  assert.equal(isEmptyFailedRun({ ...emptyFailure, status: "queued" }), false);
});

test("history ordering compares absolute timestamps across time zones", () => {
  const older = { id: "older", status: "completed", created_at: "2026-10-08T08:00:00+09:00" };
  const newer = { id: "newer", status: "completed", created_at: "2026-10-08T00:00:00Z" };
  assert.deepEqual(visibleLiveRuns([older, newer]).map((run) => run.id), ["newer", "older"]);
});
