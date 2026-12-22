import test from "node:test";
import assert from "node:assert/strict";
import { LiveEngineClient, broadcastPage, transcriptPage, createTranscriptTools, callTranscriptTool } from "../transcripts.js";

const sample = (text = "첫 문장😀\n다음 문장", status = "transcribing") => ({
  id: "run-one", title: "방송", status, transcript: text, sequence: 3,
  updated_at: "2026-10-20T00:00:00Z", transcript_path: "C:\\private\\transcript.txt",
});

test("Unicode pagination reconstructs all text, including surrogate pairs", () => {
  const run = sample();
  let cursor;
  let text = "";
  let page;
  do {
    page = transcriptPage(run, { cursor, max_chars: 4 });
    text += page.text; cursor = page.next_cursor;
  } while (page.has_more);
  assert.equal(text, run.transcript);
  assert.equal(page.end_offset, Array.from(run.transcript).length);
  assert.equal(JSON.stringify(page).includes("private"), false);
});

test("two clients read independently and replay their cursor without consuming other clients' text", () => {
  const first = transcriptPage(sample("원문"));
  const run = sample("원문 추가");
  assert.equal(transcriptPage(run, { cursor: first.next_cursor }).text, " 추가");
  assert.equal(transcriptPage(run, { cursor: first.next_cursor }).text, " 추가");
  assert.equal(transcriptPage(run).text, "원문 추가");
});

test("corrections and truncation force a complete rebuild", () => {
  const cursor = transcriptPage(sample("잘못된 전사문")).next_cursor;
  const changed = transcriptPage(sample("수정된 전사문"), { cursor, max_chars: 3 });
  assert.equal(changed.change, "replace");
  assert.equal(changed.reset_required, true);
  assert.equal(changed.start_offset, 0);
  assert.equal(changed.has_more, true);
  assert.equal(transcriptPage(sample("짧음"), { cursor }).reset_required, true);
});

test("cannot reuse a cursor across broadcasts or use malformed offsets", () => {
  const cursor = transcriptPage(sample()).next_cursor;
  assert.throws(() => transcriptPage({ ...sample(), id: "other" }, { cursor }), /Invalid cursor/);
  const invalid = Buffer.from(JSON.stringify({ v: 1, run_id: "run-one", offset: -1 })).toString("base64url");
  assert.throws(() => transcriptPage(sample(), { cursor: invalid }), /Invalid cursor/);
});

test("final unread pages are drained before finished=true", () => {
  const run = sample("가나다라마", "completed");
  const first = transcriptPage(run, { max_chars: 3 });
  assert.equal(first.finished, false);
  assert.equal(first.has_more, true);
  const last = transcriptPage(run, { cursor: first.next_cursor });
  assert.equal(last.text, "라마");
  assert.equal(last.finished, true);
});

test("bounded wait returns new text and handles an idle broadcast", async () => {
  let run = sample("이전");
  const tools = createTranscriptTools({ run: async () => run });
  const cursor = transcriptPage(run).next_cursor;
  run = sample("이전 새 내용");
  const change = await callTranscriptTool(tools, "wait_for_transcript", { run_id: run.id, cursor, wait_seconds: 0 });
  assert.equal(change.structuredContent.text, " 새 내용");
  const idle = await callTranscriptTool(tools, "wait_for_transcript", {
    run_id: run.id, cursor: change.structuredContent.next_cursor, wait_seconds: 0,
  });
  assert.equal(idle.structuredContent.timed_out, true);
  assert.equal(idle.structuredContent.change, "unchanged");
});

test("wait stops immediately on a final status, with no text duplication", async () => {
  const run = sample("원문");
  const tools = createTranscriptTools({ run: async () => ({ ...run, status: "stopped" }) });
  const result = await callTranscriptTool(tools, "wait_for_transcript", {
    run_id: run.id, cursor: transcriptPage(run).next_cursor,
  });
  assert.equal(result.structuredContent.finished, true);
  assert.equal(result.structuredContent.text, "");
  assert.equal(result.structuredContent.change, "status");
});

test("cancelled waits release work", async () => {
  const run = sample("원문");
  const tools = createTranscriptTools({ run: async () => run });
  const abort = new AbortController();
  const result = callTranscriptTool(tools, "wait_for_transcript", {
    run_id: run.id, cursor: transcriptPage(run).next_cursor,
  }, abort.signal);
  setTimeout(() => abort.abort(), 20);
  await assert.rejects(result, { name: "AbortError" });
});

test("all tools are read-only and invalid arguments cannot escape the live engine", async () => {
  const tools = createTranscriptTools({});
  assert.ok(tools.every((tool) => tool.definition.annotations.readOnlyHint));
  assert.equal(tools.length, 3);
  const invalid = await callTranscriptTool(tools, "read_live_transcript", { run_id: "../../private.txt" });
  assert.equal(invalid.isError, true);
});

test("engine confines requests to loopback and filters the run allowlist", async () => {
  assert.throws(() => new LiveEngineClient({ baseUrl: "https://example.com" }), /loopback/);
  assert.throws(() => new LiveEngineClient({ baseUrl: "http://127.0.0.1/path" }), /loopback/);
  const requests = [];
  const engine = new LiveEngineClient({ runIds: ["run-one"], fetchImpl: async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify([sample(), { ...sample(), id: "not-shared" }]));
  } });
  assert.equal((await engine.runs()).length, 1);
  await assert.rejects(engine.run("not-shared"), /not shared/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.redirect, "error");
});

test("sharing all permits archived reads while lists omit transcript text", async () => {
  const archived = { ...sample("완료된 방송의 본문", "completed"), id: "archive-one" };
  const engine = new LiveEngineClient({ runIds: [], fetchImpl: async (url) => new Response(JSON.stringify(
    url.endsWith("/api/runs") ? [sample(), archived] : archived,
  )) });
  const tools = createTranscriptTools(engine);
  const active = await callTranscriptTool(tools, "list_live_transcriptions", {});
  assert.equal(active.structuredContent.runs.length, 1);
  const all = await callTranscriptTool(tools, "list_live_transcriptions", { active_only: false });
  assert.equal(all.structuredContent.runs.length, 2);
  assert.equal(JSON.stringify(all).includes(archived.transcript), false);
  const page = await callTranscriptTool(tools, "read_live_transcript", { run_id: archived.id });
  assert.equal(page.structuredContent.text, archived.transcript);
  assert.equal(page.structuredContent.finished, true);
});

test("catalog search uses metadata, author and Korean start dates, never transcript contents", () => {
  const runs = [
    { ...sample("반도체 비공개 본문", "completed"), id: "older", title: "반도체 전망", author: "혁별이",
      created_at: "2026-10-18T15:30:00Z" },
    { ...sample("반도체 본문", "completed"), id: "other", title: "다른 방송", author: "다른 채널",
      created_at: "2026-10-19T01:00:00Z" },
    { ...sample(), id: "newer", title: "반도체 전망", author: "혁별이", created_at: "2026-10-19T15:00:00Z" },
  ];
  const page = broadcastPage(runs, { active_only: false, query: "반도체 전망", author: "혁별",
    from_date: "2026-10-19", to_date: "2026-10-19" });
  assert.deepEqual(page.runs.map((run) => run.run_id), ["older"]);
  assert.equal(broadcastPage(runs, { active_only: false, query: "비공개 본문" }).total_matching, 0);
  assert.equal(broadcastPage(runs, { active_only: false, status: "completed" }).total_matching, 2);
  assert.throws(() => broadcastPage(runs, { from_date: "2026-10-20", to_date: "2026-10-19" }), /from_date/);
});

test("catalog pages are bounded and remain stable when a newer broadcast arrives", async () => {
  const runs = Array.from({ length: 45 }, (_, index) => ({ ...sample(), id: `run-${String(index).padStart(2, "0")}`,
    created_at: "2026-10-20T00:00:00Z" }));
  const first = broadcastPage(runs);
  assert.equal(first.runs.length, 10);
  assert.equal(first.total_matching, 45);
  assert.equal(first.has_more, true);
  const next = broadcastPage([{ ...sample(), id: "new", created_at: "2026-10-21T00:00:00Z" }, ...runs],
    { cursor: first.next_cursor });
  assert.equal(next.runs.length, 10);
  assert.equal(new Set([...first.runs, ...next.runs].map((run) => run.run_id)).size, 20);
  assert.equal(next.runs.some((run) => run.run_id === "new"), false);
  assert.throws(() => broadcastPage(runs, { cursor: first.next_cursor, query: "changed" }), /changed search filters/);
  const tools = createTranscriptTools({ runs: async () => runs });
  assert.equal((await callTranscriptTool(tools, "list_live_transcriptions", { limit: 1000 })).isError, true);
  assert.equal((await callTranscriptTool(tools, "list_live_transcriptions", { from_date: "invalid" })).isError, true);
});

test("catalog cache merges concurrent loads, drops full bodies and refreshes after five seconds", async () => {
  let now = 1000;
  let requests = 0;
  const engine = new LiveEngineClient({ now: () => now, fetchImpl: async () => {
    requests++;
    return new Response(JSON.stringify([sample("긴 본문", "completed")]));
  } });
  const [one, two] = await Promise.all([engine.runs(), engine.runs()]);
  assert.equal(requests, 1);
  assert.deepEqual(one, two);
  assert.equal("transcript" in one[0], false);
  assert.equal("transcript_path" in one[0], false);
  now += 4999; await engine.runs(); assert.equal(requests, 1);
  now += 1; await engine.runs(); assert.equal(requests, 2);
});

test("a latest-text read skips history and its cursor receives only later additions", async () => {
  const run = sample("오래된 내용 최신😀");
  const tail = transcriptPage(run, { from_end: true, max_chars: 3 });
  assert.equal(tail.text, "최신😀");
  assert.equal(tail.start_offset > 0, true);
  assert.equal(tail.has_more, false);
  const appended = transcriptPage({ ...run, transcript: run.transcript + " 추가" }, { cursor: tail.next_cursor });
  assert.equal(appended.text, " 추가");
  const tools = createTranscriptTools({ run: async () => run });
  assert.equal((await callTranscriptTool(tools, "read_live_transcript", {
    run_id: run.id, from_end: true, cursor: tail.next_cursor,
  })).isError, true);
});
