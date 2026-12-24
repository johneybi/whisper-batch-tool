import assert from "node:assert/strict";
import test from "node:test";
import {
  automationReadiness, automationSettingsDraft, automationStatusErrors, buildAutomationSettingsPayload,
  canStopAutomaticVideo, createAutomationRequestQueue, formatAutomationTime, isCanonicalChannelId,
  jobStatePresentation, normalizeChannelAutomationState, publicCallbackError, reconcileAutomationDraft,
  reconcileAutomationErrors, safeAutomationMessage, subscriptionPresentation, validationPresentation,
  videoStatePresentation
} from "./channelAutomationPresentation.js";

const channelId = "UC" + "a".repeat(20) + "_-";
const timestamp = Date.UTC(2026, 9, 14, 3, 4, 5) / 1000;
const makeState = (overrides = {}) => ({
  settings: { enabled: true, public_base_url: "https://callback.example.com", api_key_configured: true, secret_persistence: "encrypted" },
  connection: { ready: true, enabled: true, callback_configured: true, api_key_configured: true, management_configured: true, blocking_reasons: [], last_error: null },
  channels: [], videos: [], ...overrides
});

test("only the canonical UC plus 22 character ID is accepted", () => {
  assert.equal(isCanonicalChannelId(channelId), true);
  for (const invalid of [null, "", "uc" + "a".repeat(22), "UC" + "a".repeat(21), "UC" + "a".repeat(23), "UC" + "가".repeat(22), `${channelId}\n`, ` ${channelId}`, "@channel", `https://www.youtube.com/channel/${channelId}`, "UC" + ".".repeat(22)]) {
    assert.equal(isCanonicalChannelId(invalid), false, String(invalid));
  }
});

test("callback validation requires HTTPS without embedded credentials and rejects local destinations", () => {
  assert.equal(publicCallbackError("https://callback.example.com/notifications"), "");
  assert.equal(publicCallbackError(" https://callback.example.com/ "), "");
  assert.equal(publicCallbackError("", false), "");
  assert.ok(publicCallbackError("", true));
  for (const address of ["http://example.com", "https://user:secret@example.com", "https://example.com?key=secret", "https://example.com/#key", "https://localhost", "https://local.localhost", "https://engine.local", "https://engine", "https://127.1", "https://10.0.0.1", "https://172.16.1.1", "https://172.31.1.1", "https://192.168.1.1", "https://169.254.1.1", "https://100.64.1.1", "https://[::1]", "https://[::]", "https://[fd00::1]", "https://[fe80::1]", "https://[::ffff:127.0.0.1]", "not a URL"]) {
    assert.ok(publicCallbackError(address), address);
  }
});

test("blank keys keep the existing secret, deletion is explicit, and payloads only contain editable fields", () => {
  const draft = { enabled: true, public_base_url: " https://callback.example.com/ ", api_key_configured: true, unrelated: "omit" };
  const expected = { enabled: true, public_base_url: "https://callback.example.com/" };
  assert.deepEqual(buildAutomationSettingsPayload(draft, ""), expected);
  assert.deepEqual(buildAutomationSettingsPayload(draft, "  "), expected);
  assert.deepEqual(buildAutomationSettingsPayload(draft, " new-secret "), { ...expected, api_key: "new-secret" });
  assert.deepEqual(buildAutomationSettingsPayload(draft, "", true), { ...expected, clear_api_key: true });
  assert.throws(() => buildAutomationSettingsPayload(draft, "new-secret", true), /하나만/);
  assert.throws(() => buildAutomationSettingsPayload({ enabled: true, public_base_url: "" }), /HTTPS/);
  assert.deepEqual(buildAutomationSettingsPayload({ enabled: false, public_base_url: "" }), { enabled: false, public_base_url: "" });
});

test("refreshes preserve an unsaved draft and never fill the key input from settings", () => {
  const draft = { enabled: false, public_base_url: "https://edited.example.com" };
  const incoming = { enabled: true, public_base_url: "https://saved.example.com", api_key: "must-not-enter-form" };
  assert.equal(reconcileAutomationDraft(draft, incoming, true), draft);
  assert.deepEqual(reconcileAutomationDraft(draft, incoming, false), { enabled: true, public_base_url: "https://saved.example.com" });
  assert.deepEqual(automationSettingsDraft(incoming), { enabled: true, public_base_url: "https://saved.example.com" });
});

test("numeric seconds are formatted as seconds, including epoch zero, and invalid values have no invented time", () => {
  const options = { timeZone: "UTC" };
  assert.equal(formatAutomationTime(timestamp, options), new Intl.DateTimeFormat("ko-KR", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false, ...options
  }).format(new Date("2026-10-14T03:04:05Z")));
  assert.ok(formatAutomationTime(0, options).includes("1970"));
  for (const value of [null, undefined, "2026-10-14", String(timestamp), NaN, Infinity, -1, 1e20]) assert.equal(formatAutomationTime(value), "-");
});

test("backend messages are redacted before display without losing useful error context", () => {
  assert.equal(safeAutomationMessage("Quota exceeded; submitted secret-token", ["secret-token"]), "Quota exceeded; submitted [숨김]");
  for (const message of ["https://api.example.com?key=secret-token&part=snippet", "API_KEY=secret-token", "api key: secret-token", "Authorization: secret-token", "Bearer secret-token", "bad AIza" + "x".repeat(32)]) {
    const safe = safeAutomationMessage(message);
    assert.ok(!safe.includes("secret-token"), safe);
    assert.ok(!safe.includes("AIza"), safe);
    assert.ok(safe.includes("[숨김]"), safe);
  }
  assert.equal(safeAutomationMessage(null), "");
});

test("snapshot normalization strips credentials and preserves first-observed audit evidence", () => {
  const input = makeState();
  input.settings.api_key = "sensitive";
  input.connection.last_error = "Invalid sensitive";
  input.videos = [{ video_id: "video", channel_id: channelId, state: "live", job_state: "running", run_id: "run", checked_at: timestamp,
    api_key: "sensitive", validation: { phase: "transition_verified", upcoming_confirmed_at: timestamp - 60, live_confirmed_at: timestamp,
      run_id: "run", transcription_started: true, api_key: "sensitive" } }];
  const normalized = normalizeChannelAutomationState(input, ["sensitive"]);
  assert.ok(!JSON.stringify(normalized).includes("sensitive"));
  assert.equal(normalized.settings.api_key, undefined);
  assert.equal(normalized.connection.last_error, "Invalid [숨김]");
  assert.equal(normalized.videos[0].checked_at, timestamp);
  assert.equal(normalized.videos[0].validation.upcoming_confirmed_at, timestamp - 60);
  assert.equal(normalized.videos[0].validation.transcription_started, true);
  assert.equal(input.settings.api_key, "sensitive");
  for (const invalid of [null, {}, { settings: {}, connection: {}, channels: [], videos: null }]) {
    assert.throws(() => normalizeChannelAutomationState(invalid), /상태를 읽지 못했습니다/);
  }
});

test("readiness distinguishes an absent bridge, a paused feature, missing setup, connection errors, and ready state", () => {
  assert.equal(automationReadiness(null, false).title, "데스크톱 연결 필요");
  assert.equal(automationReadiness(null).title, "상태 확인 중");
  assert.equal(automationReadiness(null, true, "IPC failed").title, "상태 확인 실패");
  const state = makeState();
  assert.equal(automationReadiness(state).title, "자동 전사 준비됨");
  state.settings.enabled = false;
  assert.equal(automationReadiness(state).title, "자동 전사 꺼짐");
  state.settings.enabled = true;
  state.connection.api_key_configured = false;
  assert.equal(automationReadiness(state).title, "설정 필요");
  assert.ok(automationReadiness(state).reasons.some((reason) => reason.code === "api_key_required"));
  state.connection.api_key_configured = true;
  state.connection.ready = false;
  assert.equal(automationReadiness(state).title, "연결 준비 중");
  state.connection.last_error = "subscription refused";
  assert.equal(automationReadiness(state).title, "연결 오류");
});

test("server blockers remain actionable even if ready is true and configured flags are set", () => {
  const state = makeState();
  state.connection.blocking_reasons = [{ code: "quota", message: "API 할당량을 확인하세요." }];
  assert.equal(automationReadiness(state).title, "설정 필요");
  assert.equal(automationReadiness(state).reasons[0].message, "API 할당량을 확인하세요.");
});

test("subscription status reflects disabled channels and never claims an unknown status is active", () => {
  const expected = { idle: "구독 준비 중", pending: "구독 확인 대기", subscribing: "구독 확인 대기", unsubscribing: "해지 확인 대기", active: "구독 활성", disabled: "비활성", error: "구독 오류" };
  for (const [status, label] of Object.entries(expected)) assert.equal(subscriptionPresentation({ enabled: true, status }).label, label);
  assert.equal(subscriptionPresentation({ enabled: false, status: "active" }).label, "비활성");
  assert.equal(subscriptionPresentation({ enabled: true, status: "future" }).variant, "outline");
});

test("SQLite channel enabled values normalize only explicit 0/1 and booleans", () => {
  for (const [enabled, expected] of [[true, true], [false, false], [1, true], [0, false], ["1", false], ["0", false], ["true", false], [2, false], [null, false]]) {
    const normalized = normalizeChannelAutomationState(makeState({ channels: [{ channel_id: channelId, enabled, status: "active" }] }));
    assert.equal(normalized.channels[0].enabled, expected, String(enabled));
    assert.equal(subscriptionPresentation(normalized.channels[0]).label, expected ? "구독 활성" : "비활성");
    assert.equal(subscriptionPresentation({ enabled, status: "active" }).label, expected ? "구독 활성" : "비활성");
  }
});

test("real subscription snapshots keep pending mode and show unsubscribe confirmation after enabled becomes 0", () => {
  for (const [status, enabled, pending_mode, label] of [
    ["idle", 1, null, "구독 준비 중"],
    ["subscribing", 1, "subscribe", "구독 확인 대기"],
    ["unsubscribing", 0, "unsubscribe", "해지 확인 대기"],
    ["active", 1, null, "구독 활성"],
    ["active", 1, "subscribe", "구독 확인 대기"],
    ["disabled", 0, null, "비활성"],
    ["error", 0, null, "구독 오류"]
  ]) {
    const normalized = normalizeChannelAutomationState(makeState({ channels: [{ channel_id: channelId, enabled, status, pending_mode }] }));
    assert.equal(normalized.channels[0].pending_mode, pending_mode);
    assert.equal(subscriptionPresentation(normalized.channels[0]).label, label);
  }
});

test("subscription errors can coexist with an unexpired old lease without hiding the error", () => {
  const channel = normalizeChannelAutomationState(makeState({ channels: [{ channel_id: channelId, enabled: 1, status: "error",
    pending_mode: null, lease_expires_at: timestamp + 60, last_error: "Subscription intent timed out" }] })).channels[0];
  const status = subscriptionPresentation(channel, timestamp);
  assert.equal(status.label, "구독 오류");
  assert.equal(status.variant, "destructive");
  assert.ok(status.hint.includes("기존 구독의 유효기간"));
  assert.equal(subscriptionPresentation(channel, timestamp + 61).hint, "");
  assert.equal(channel.last_error, "Subscription intent timed out");
});

test("video discovery and job state remain independent and only unfinished jobs can be stopped", () => {
  const expected = { upcoming: "방송 예정", live: "방송 중", ended: "방송 종료", regular: "일반 영상", unavailable: "영상 접근 불가", expired: "확인 기간 만료" };
  for (const [state, label] of Object.entries(expected)) assert.equal(videoStatePresentation(state).label, label);
  for (const job_state of ["queued", "running", "capturing", "transcribing", "reconnecting"]) assert.equal(canStopAutomaticVideo({ state: "live", job_state }), true);
  for (const job_state of [null, "", "stopped", "interrupted", "completed", "failed", "expired", "stopping", "unknown"]) assert.equal(canStopAutomaticVideo({ state: "live", job_state }), false);
  assert.equal(jobStatePresentation("stopped").label, "사용자 중지");
  assert.equal(jobStatePresentation("interrupted").variant, "destructive");
  assert.equal(jobStatePresentation(null).label, "전사 작업 없음");
});

test("transition verification requires observed upcoming, subsequent live, and actual transcription evidence", () => {
  const audit = { phase: "transition_verified", upcoming_confirmed_at: timestamp, live_confirmed_at: timestamp + 60, transcription_started: true };
  assert.equal(validationPresentation(audit).variant, "success");
  for (const change of [{ upcoming_confirmed_at: null }, { live_confirmed_at: null }, { live_confirmed_at: timestamp - 1 }, { transcription_started: false }]) {
    assert.equal(validationPresentation({ ...audit, ...change }).variant, "warning");
  }
  for (const phase of ["discovered", "waiting_for_live", "live_confirmed", "transcribing"]) assert.notEqual(validationPresentation({ phase }).variant, "success");
  assert.equal(validationPresentation(null), null);
});

test("background refresh cannot clear errors; acknowledgment suppresses the same error until a new occurrence", () => {
  const notice = { id: "connection", label: "연결", message: "callback failed" };
  assert.deepEqual(reconcileAutomationErrors([notice], []).errors, [notice]);
  assert.deepEqual(reconcileAutomationErrors([], [notice], { connection: notice.message }).errors, []);
  const changed = { ...notice, message: "quota exhausted" };
  assert.deepEqual(reconcileAutomationErrors([], [changed], { connection: notice.message }).errors, [changed]);
  const resolved = reconcileAutomationErrors([], [], { connection: notice.message });
  assert.deepEqual(resolved.acknowledged, {});
  assert.deepEqual(reconcileAutomationErrors([], [notice], resolved.acknowledged).errors, [notice]);
  const state = makeState({ channels: [{ channel_id: channelId, last_error: "channel error" }], videos: [{ video_id: "video", title: "Broadcast", last_error: "video error" }] });
  assert.deepEqual(automationStatusErrors(state).map((item) => item.id), [`channel:${channelId}`, "video:video"]);
});

test("the IPC queue serializes a snapshot and mutations without overlapping calls", async () => {
  const queue = createAutomationRequestQueue();
  const events = [];
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const first = queue.run(async () => { events.push("snapshot:start"); await blocked; events.push("snapshot:end"); });
  const second = queue.run(async () => { events.push("save:start"); events.push("save:end"); return "saved"; });
  await Promise.resolve();
  assert.equal(queue.busy, true);
  assert.deepEqual(events, ["snapshot:start"]);
  release();
  await first;
  assert.equal(await second, "saved");
  assert.deepEqual(events, ["snapshot:start", "snapshot:end", "save:start", "save:end"]);
  assert.equal(queue.busy, false);
});

test("failed IPC requests do not block later operations and disposal skips work waiting in the queue", async () => {
  const queue = createAutomationRequestQueue();
  const failure = queue.run(() => { throw new Error("failed"); });
  const recovery = queue.run(() => "recovered");
  await assert.rejects(failure, /failed/);
  assert.equal(await recovery, "recovered");
  let release;
  let queuedCalled = false;
  const running = queue.run(() => new Promise((resolve) => { release = resolve; }));
  const queued = queue.run(() => { queuedCalled = true; });
  await Promise.resolve();
  queue.dispose();
  release();
  await Promise.all([running, queued]);
  assert.equal(queuedCalled, false);
  assert.equal(await queue.run(() => "late"), undefined);
  assert.equal(queue.busy, false);
});
