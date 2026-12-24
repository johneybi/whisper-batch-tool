import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createTranscriptServer, loadAccessKey, MODERN_VERSION } from "../server.js";

async function fixture(t) {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "whisper-mcp-http-"));
  const run = { id: "run-one", title: "테스트 방송", status: "transcribing", transcript: "첫 번째 내용",
    sequence: 1, updated_at: new Date().toISOString(), transcript_path: "C:\\private\\secret.txt" };
  const engine = { run: async () => ({ ...run }), runs: async () => [{ ...run }] };
  const accessKey = randomBytes(32).toString("base64url");
  const app = await createTranscriptServer({ engine, stateDir, accessKey,
    post: async (_url, options) => ({ status: 200, ok: true,
      body: JSON.stringify({ challenge: JSON.parse(options.body).challenge }) }) });
  const url = await app.listen(0);
  t.after(async () => { await app.close(); await rm(stateDir, { recursive: true, force: true }); });
  return { app, run, url, stateDir };
}

async function modern(url, method, extra = {}, extraHeaders = {}) {
  const body = { jsonrpc: "2.0", id: 1, method, params: {
    ...extra, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
      "io.modelcontextprotocol/clientCapabilities": {} },
  } };
  const response = await fetch(url, { method: "POST", headers: {
    "Content-Type": "application/json", Accept: "application/json", "MCP-Protocol-Version": MODERN_VERSION,
    "Mcp-Method": method, ...(method === "tools/call" ? { "Mcp-Name": extra.name } : {}), ...extraHeaders,
  }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}

test("official MCP SDK connects, discovers three tools and reads independent updates", async (t) => {
  const { url, run } = await fixture(t);
  const client = new Client({ name: "integration-test", version: "1.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  t.after(() => client.close());
  const listed = await client.listTools();
  assert.equal(listed.tools.length, 3);
  assert.ok(listed.tools.every((tool) => tool.annotations.readOnlyHint));
  const first = await client.callTool({ name: "read_live_transcript", arguments: { run_id: run.id } });
  assert.equal(first.structuredContent.text, "첫 번째 내용");
  run.transcript += " 새 문장";
  const added = await client.callTool({ name: "read_live_transcript", arguments: {
    run_id: run.id, cursor: first.structuredContent.next_cursor,
  } });
  assert.equal(added.structuredContent.text, " 새 문장");
  assert.equal(JSON.stringify(added).includes("private"), false);
});

test("modern discovery exposes events and dispatches the same transcript tools", async (t) => {
  const { url } = await fixture(t);
  const discovery = await modern(url, "server/discover");
  assert.equal(discovery.status, 200);
  assert.equal(discovery.body.result.resultType, "complete");
  assert.ok(discovery.body.result.capabilities.events);
  assert.equal((await modern(url, "events/list")).body.result.events[0].name, "transcript.updated");
  const read = await modern(url, "tools/call", { name: "read_live_transcript", arguments: { run_id: "run-one" } });
  assert.equal(read.body.result.structuredContent.text, "첫 번째 내용");
  assert.equal((await modern(url, "tools/list")).body.result.tools.length, 3);
});

test("modern subscriptions verify callbacks, persist and unsubscribe through HTTP", async (t) => {
  const { url, app } = await fixture(t);
  const params = { name: "transcript.updated", arguments: { run_id: "run-one" },
    delivery: { mode: "webhook", url: "https://receiver.example/callback",
      secret: `whsec_${randomBytes(32).toString("base64")}` } };
  const subscribed = await modern(url, "events/subscribe", params);
  assert.ok(subscribed.body.result.id);
  assert.equal(app.events.subscriptions.size, 1);
  assert.equal((await modern(url, "events/unsubscribe", params)).status, 200);
  assert.equal(app.events.subscriptions.size, 0);
});

test("HTTP boundary blocks wrong paths, origins and methods", async (t) => {
  const { url } = await fixture(t);
  assert.equal((await fetch(new URL("/mcp", url))).status, 404);
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url, { headers: { Origin: "https://untrusted.example" } })).status, 403);
  assert.equal((await fetch(new URL("/healthz", url))).status, 200);
  const invalid = await modern(url, "tools/list", {}, { "Mcp-Method": "tools/call" });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.error.code, -32020);
  const unknown = await modern(url, "unknown/method");
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.error.code, -32601);
});

test("generated URL access key remains stable across restarts", async (t) => {
  const { stateDir } = await fixture(t);
  const first = await loadAccessKey(stateDir);
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(await loadAccessKey(stateDir), first);
  await assert.rejects(loadAccessKey(stateDir, "short"), /32–128/);
});
