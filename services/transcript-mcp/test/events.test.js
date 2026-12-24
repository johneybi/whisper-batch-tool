import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Webhook } from "standardwebhooks";
import { TranscriptEvents, validateCallback, isPublicAddress, webhookPost } from "../events.js";

const key = () => `whsec_${randomBytes(32).toString("base64")}`;
const subscription = (secret = key()) => ({ name: "transcript.updated", arguments: { run_id: "run-one" },
  delivery: { mode: "webhook", url: "https://receiver.example/callback", secret } });

async function fixture(t, { fail = false } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "whisper-mcp-events-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const run = { id: "run-one", title: "방송", status: "transcribing", transcript: "처음", sequence: 1,
    updated_at: new Date().toISOString() };
  const reads = [];
  const engine = { run: async (id) => { reads.push(id); return { ...run }; },
    runs: async () => { throw new Error("Monitoring must not load the full archive."); } };
  let now = Date.now();
  const deliveries = [];
  const post = async (url, options) => {
    const payload = JSON.parse(options.body);
    deliveries.push({ payload, ...options });
    if (payload.type === "verification") return { ok: true, status: 200, body: JSON.stringify({ challenge: payload.challenge }) };
    return { ok: !fail, status: fail ? 503 : 200, body: "" };
  };
  const create = async () => {
    const events = new TranscriptEvents({ engine, stateDir: dir, principal: "owner", post, now: () => now });
    await events.initialize(); return events;
  };
  const events = await create();
  return { events, create, engine, reads, run, deliveries, advance: (ms) => { now += ms; } };
}

test("monitoring reads only subscribed broadcasts, once per broadcast, and stays idle without subscriptions", async (t) => {
  const { events, reads, deliveries, run } = await fixture(t);
  await events.tick();
  assert.equal(reads.length, 0);
  await events.subscribe(subscription());
  const other = subscription();
  other.delivery.url = "https://another.example/callback";
  await events.subscribe(other);
  reads.length = 0;
  run.transcript += " 추가";
  await events.tick();
  assert.deepEqual(reads, ["run-one"]);
  assert.equal(deliveries.filter((entry) => entry.payload.name).length, 2);
});

test("an unavailable subscription does not block another broadcast", async (t) => {
  const { events, engine, run, deliveries } = await fixture(t);
  await events.subscribe({ ...subscription(), arguments: { run_id: "unavailable" } });
  await events.subscribe(subscription());
  engine.run = async (id) => {
    if (id === "unavailable") throw new Error("No longer shared.");
    return { ...run };
  };
  run.transcript += " 추가";
  await events.tick();
  const updates = deliveries.filter((entry) => entry.payload.name);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].payload.data.run_id, "run-one");
});

test("callbacks reject local addresses, mapped IPv6, credentials and redirect schemes", async () => {
  for (const address of ["127.0.0.1", "10.0.0.1", "169.254.169.254", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "0.0.0.0"]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  assert.equal(isPublicAddress("1.1.1.1"), true);
  for (const url of ["http://example.com", "https://user:pass@example.com", "https://example.com:444/", "https://example.com/#secret"]) {
    assert.throws(() => validateCallback(url));
  }
  await assert.rejects(webhookPost("https://receiver.example", {}, async () => [
    { address: "1.1.1.1", family: 4 }, { address: "127.0.0.1", family: 4 },
  ]), /non-public/);
});

test("verification and delivery use valid Standard Webhooks signatures", async (t) => {
  const { events, run, deliveries } = await fixture(t);
  const params = subscription();
  await events.subscribe(params);
  const verify = deliveries[0];
  assert.deepEqual(new Webhook(params.delivery.secret).verify(verify.body, verify.headers), verify.payload);
  run.transcript += " 새 내용"; run.sequence += 1;
  await events.tick();
  const event = deliveries[1];
  assert.equal(event.payload.name, "transcript.updated");
  assert.equal(event.payload.data.run_id, run.id);
  assert.equal(event.payload.data.total_chars, Array.from(run.transcript).length);
  assert.deepEqual(new Webhook(params.delivery.secret).verify(event.body, event.headers), event.payload);
  assert.equal(event.body.includes("새 내용"), false);
});

test("subscriptions are idempotent, survive restart and unsubscribe idempotently", async (t) => {
  const { events, create, run, deliveries } = await fixture(t);
  const params = subscription();
  const first = await events.subscribe(params);
  assert.equal((await events.subscribe(params)).id, first.id);
  assert.equal(events.subscriptions.size, 1);
  const restarted = await create();
  run.transcript += " 이어짐";
  await restarted.tick();
  assert.equal(deliveries.filter((entry) => entry.payload.name).length, 1);
  await restarted.unsubscribe(params); await restarted.unsubscribe(params);
  assert.equal((await create()).subscriptions.size, 0);
});

test("unchanged broadcasts stay quiet and completion bypasses the update interval", async (t) => {
  const { events, run, deliveries, advance } = await fixture(t);
  await events.subscribe(subscription());
  await events.tick();
  assert.equal(deliveries.length, 1);
  run.transcript += " 변경"; await events.tick();
  assert.equal(deliveries.length, 2);
  run.transcript += " 추가"; advance(1000); await events.tick();
  assert.equal(deliveries.length, 2);
  run.status = "completed"; await events.tick();
  assert.equal(deliveries.length, 3);
  assert.equal(deliveries[2].payload.data.status, "completed");
});

test("pending event IDs survive failed delivery and a process restart", async (t) => {
  const { events, create, run, deliveries, advance } = await fixture(t, { fail: true });
  await events.subscribe(subscription());
  run.transcript += " 새 내용"; await events.tick();
  const id = deliveries[1].payload.eventId;
  const restarted = await create();
  advance(3000); await restarted.tick();
  assert.equal(deliveries[2].payload.eventId, id);
  assert.deepEqual(deliveries[2].payload, deliveries[1].payload);
});

test("subscriptions expire and failed verification does not persist", async (t) => {
  const { events, run, deliveries, advance } = await fixture(t);
  await events.subscribe({ ...subscription(), ttlMs: 60000 });
  advance(60001); run.transcript += " 끝"; await events.tick();
  assert.equal(events.subscriptions.size, 0);
  assert.equal(deliveries.length, 1);
  events.post = async () => ({ ok: true, status: 200, body: '{"challenge":"wrong"}' });
  await assert.rejects(events.subscribe(subscription()), /verification failed/);
  assert.equal(events.subscriptions.size, 0);
});

test("subscription filters and key sizes are validated before any callback", async (t) => {
  const { events, deliveries } = await fixture(t);
  const params = subscription();
  await assert.rejects(events.subscribe({ ...params, delivery: { ...params.delivery, secret: "whsec_YQ==" } }), /24–64/);
  await assert.rejects(events.subscribe({ ...params, arguments: { run_id: "../../secret" } }));
  assert.equal(deliveries.length, 0);
});
