const assert = require("node:assert/strict");
const test = require("node:test");
const { createExecutionCoordinator } = require("./executionCoordinator.cjs");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function coordinator(overrides = {}) {
  return createExecutionCoordinator({
    liveService: { hasActiveRuns: async () => false, createRun: async () => ({ id: "run" }) },
    ...overrides
  });
}

test("file reservation blocks live and competing file starts while status probing", async () => {
  const probe = deferred();
  const work = deferred();
  let liveCalls = 0;
  const manager = coordinator({ liveService: {
    hasActiveRuns: () => probe.promise,
    createRun: async () => { liveCalls += 1; return { id: "run" }; }
  } });
  const task = manager.beginFile(() => work.promise);
  assert.throws(() => manager.startLive({}), { statusCode: 409 });
  assert.throws(() => manager.beginFile(() => undefined), { statusCode: 409 });
  probe.resolve(false);
  await Promise.resolve();
  assert.equal(manager.state().fileBusy, true);
  assert.throws(() => manager.startLive({}), { statusCode: 409 });
  work.resolve("done");
  assert.equal(await task, "done");
  assert.equal(liveCalls, 0);
  assert.equal(manager.state().busy, false);
});

test("pending live starts block file starts until all creation requests settle", async () => {
  const first = deferred();
  const second = deferred();
  let calls = 0;
  const manager = coordinator({ liveService: {
    hasActiveRuns: async () => false,
    createRun: () => (++calls === 1 ? first.promise : second.promise)
  } });
  const one = manager.startLive({});
  const two = manager.startLive({});
  assert.equal(manager.state().liveStarting, 2);
  assert.throws(() => manager.beginFile(() => undefined), { statusCode: 409 });
  first.resolve({ id: "one" });
  await one;
  assert.equal(manager.state().liveStarting, 1);
  assert.throws(() => manager.beginFile(() => undefined), { statusCode: 409 });
  second.resolve({ id: "two" });
  await two;
  assert.equal(manager.state().busy, false);
});

test("file starts always check the current backend live state", async () => {
  let started = false;
  const manager = coordinator({ liveService: {
    hasActiveRuns: async () => true,
    createRun: async () => ({ id: "run" })
  } });
  await assert.rejects(manager.beginFile(() => { started = true; }), { statusCode: 409, reason: "live-transcription" });
  assert.equal(started, false);
  assert.equal(manager.state().busy, false);
});

test("probe and worker failures release file reservations", async () => {
  let failProbe = true;
  const manager = coordinator({ liveService: {
    hasActiveRuns: async () => { if (failProbe) throw new Error("offline"); return false; },
    createRun: async () => ({ id: "run" })
  } });
  await assert.rejects(manager.beginFile(() => undefined), /offline/);
  assert.equal(manager.state().busy, false);
  failProbe = false;
  await assert.rejects(manager.beginFile(() => { throw new Error("worker failed"); }), /worker failed/);
  assert.equal(manager.state().busy, false);
  assert.equal(await manager.beginFile(() => "retry"), "retry");
});

test("failed live creation releases its reservation", async () => {
  const manager = coordinator({ liveService: {
    hasActiveRuns: async () => false,
    createRun: async () => { throw new Error("unavailable"); }
  } });
  await assert.rejects(manager.startLive({}), /unavailable/);
  assert.equal(manager.state().busy, false);
  assert.equal(await manager.beginFile(() => "done"), "done");
});

test("existing file workers and app shutdown reject new work", () => {
  const active = coordinator({ isFileActive: () => true });
  assert.throws(() => active.startLive({}), { statusCode: 409 });
  assert.throws(() => active.beginFile(() => undefined), { statusCode: 409 });
  const closing = coordinator({ isClosing: () => true });
  assert.throws(() => closing.startLive({}), { statusCode: 503 });
  assert.throws(() => closing.beginFile(() => undefined), { statusCode: 503 });
});

test("shutdown during a probe prevents launching the file worker", async () => {
  const probe = deferred();
  let closing = false;
  let started = false;
  const manager = coordinator({
    isClosing: () => closing,
    liveService: { hasActiveRuns: () => probe.promise, createRun: async () => ({ id: "run" }) }
  });
  const task = manager.beginFile(() => { started = true; });
  closing = true;
  probe.resolve(false);
  await assert.rejects(task, { statusCode: 503 });
  assert.equal(started, false);
  assert.equal(manager.state().busy, false);
});
