const assert = require("node:assert/strict");
const test = require("node:test");
const { createAutoTranscriptionManager } = require("./autoTranscriptionService.cjs");
const { createExecutionCoordinator } = require("./executionCoordinator.cjs");

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function job(videoId) {
  return { video_id: videoId, source_url: `https://www.youtube.com/watch?v=${videoId}`, title: `Title ${videoId}` };
}

function fixture({ liveOverrides = {}, ...overrides } = {}) {
  const starts = [];
  const stops = [];
  const logs = [];
  const timers = [];
  const cleared = [];
  const liveService = {
    listAutoJobs: async () => ({ jobs: [] }),
    stopRun: async (id) => { stops.push(id); return { id, status: "stopped" }; },
    ...liveOverrides
  };
  const manager = createAutoTranscriptionManager({
    liveService,
    startRun: async (payload) => { starts.push(payload); return { id: `accepted-${payload.auto_video_id}` }; },
    onLog: (message) => logs.push(message),
    setIntervalImpl: (callback, interval) => {
      const handle = { callback, interval, unrefs: 0, unref() { this.unrefs += 1; } };
      timers.push(handle);
      return handle;
    },
    clearIntervalImpl: (handle) => cleared.push(handle),
    ...overrides
  });
  return { manager, liveService, starts, stops, logs, timers, cleared };
}

test("requires the injected queue, stop and shared start functions", () => {
  assert.throws(() => createAutoTranscriptionManager(), TypeError);
  assert.throws(() => createAutoTranscriptionManager({
    liveService: { listAutoJobs() {}, stopRun() {}, createRun() {} }
  }), /start callback/);
  assert.throws(() => createAutoTranscriptionManager({
    liveService: { listAutoJobs() {} }, startRun() {}
  }), /run stopping/);
});

test("construction, pre-start ticks and stopped ticks perform no service work", async () => {
  let lists = 0;
  const f = fixture({ liveOverrides: { listAutoJobs: async () => { lists += 1; return { jobs: [job("one")] }; } } });
  await f.manager.tick();
  f.manager.stop();
  await f.manager.tick();
  assert.equal(lists, 0);
  assert.deepEqual(f.starts, []);
  assert.deepEqual(f.timers, []);
});

test("start checks immediately, creates one default timer and unreferences it", async () => {
  let lists = 0;
  const f = fixture({ liveOverrides: { listAutoJobs: async () => { lists += 1; return { jobs: [] }; } } });
  f.manager.start();
  f.manager.start();
  await f.manager.tick();
  assert.equal(lists, 1);
  assert.equal(f.timers.length, 1);
  assert.equal(f.timers[0].interval, 3000);
  assert.equal(f.timers[0].unrefs, 1);
  f.timers[0].callback();
  await f.manager.tick();
  assert.equal(lists, 2);
  f.manager.stop();
  f.manager.stop();
  assert.deepEqual(f.cleared, [f.timers[0]]);
  f.timers[0].callback();
  await f.manager.tick();
  assert.equal(lists, 2);
});

test("custom intervals and numeric zero timer handles work without unref", async () => {
  const callbacks = [];
  const f = fixture({
    intervalMs: 125,
    setIntervalImpl: (callback, interval) => { callbacks.push({ callback, interval }); return 0; }
  });
  f.manager.start();
  await f.manager.tick();
  f.manager.stop();
  assert.equal(callbacks[0].interval, 125);
  assert.deepEqual(f.cleared, [0]);
});

test("only lists durable jobs and forwards the exact automatic payload through startRun", async () => {
  const pending = job("one");
  const f = fixture({ liveOverrides: {
    listAutoJobs: async () => ({ jobs: [pending], configured: true }),
    initialize: () => assert.fail("manager must not initialize the service"),
    listRuns: () => assert.fail("manager must not poll runs"),
    createRun: () => assert.fail("manager must use the shared start callback"),
    ackAutoJob: () => assert.fail("backend records accepted jobs atomically"),
    requeueAutoJob: () => assert.fail("manager must not requeue jobs")
  } });
  f.manager.start();
  await f.manager.tick();
  assert.deepEqual(f.starts, [{
    source_url: pending.source_url,
    title: pending.title,
    chunk_seconds: 30,
    start_from_beginning: true,
    auto_video_id: pending.video_id
  }]);
  assert.deepEqual(f.logs, []);
  assert.deepEqual(f.stops, []);
  f.manager.stop();
});

test("submits no more than two jobs per tick and later reads the remaining backend queue", async () => {
  const queue = [job("one"), job("two"), job("three")];
  const submitted = [];
  const f = fixture({
    liveOverrides: { listAutoJobs: async () => ({ jobs: queue.slice() }) },
    startRun: async (payload) => {
      submitted.push(payload.auto_video_id);
      queue.splice(queue.findIndex((item) => item.video_id === payload.auto_video_id), 1);
      return { id: `backend-${payload.auto_video_id}` };
    }
  });
  f.manager.start();
  await f.manager.tick();
  assert.deepEqual(submitted, ["one", "two"]);
  await f.manager.tick();
  assert.deepEqual(submitted, ["one", "two", "three"]);
  f.manager.stop();
});

test("overlapping manual and timer ticks share pending listing", async () => {
  const listing = deferred();
  const entered = deferred();
  let lists = 0;
  const f = fixture({ liveOverrides: {
    listAutoJobs: () => { lists += 1; entered.resolve(); return listing.promise; }
  } });
  f.manager.start();
  await entered.promise;
  const one = f.manager.tick();
  const two = f.manager.tick();
  f.timers[0].callback();
  assert.equal(lists, 1);
  listing.resolve({ jobs: [job("one")] });
  await Promise.all([one, two]);
  assert.equal(lists, 1);
  assert.equal(f.starts.length, 1);
  f.manager.stop();
});

test("submissions are sequential and keep overlapping ticks from rereading the queue", async () => {
  const submitted = deferred();
  const entered = deferred();
  let lists = 0;
  const starts = [];
  const f = fixture({
    liveOverrides: { listAutoJobs: async () => { lists += 1; return { jobs: [job("one"), job("two"), job("three")] }; } },
    startRun: (payload) => {
      starts.push(payload.auto_video_id);
      entered.resolve();
      return starts.length === 1 ? submitted.promise : Promise.resolve({ id: "second-run" });
    }
  });
  f.manager.start();
  await entered.promise;
  const tick = f.manager.tick();
  f.timers[0].callback();
  assert.deepEqual(starts, ["one"]);
  assert.equal(lists, 1);
  submitted.resolve({ id: "first-run" });
  await tick;
  assert.deepEqual(starts, ["one", "two"]);
  assert.equal(lists, 1);
  f.manager.stop();
});

for (const action of ["stop", "close"]) {
  test(`${action} while listing prevents all new starts`, async () => {
    const listing = deferred();
    const entered = deferred();
    let closing = false;
    const f = fixture({
      isClosing: () => closing,
      liveOverrides: { listAutoJobs: () => { entered.resolve(); return listing.promise; } }
    });
    f.manager.start();
    await entered.promise;
    const tick = f.manager.tick();
    if (action === "stop") f.manager.stop();
    else closing = true;
    listing.resolve({ jobs: [job("one"), job("two")] });
    await tick;
    await f.manager.tick();
    assert.deepEqual(f.starts, []);
    assert.deepEqual(f.stops, []);
    f.manager.stop();
  });

  test(`${action} while submitting stops the actual late run and skips the second job`, async () => {
    const submission = deferred();
    const entered = deferred();
    const starts = [];
    let closing = false;
    const f = fixture({
      isClosing: () => closing,
      liveOverrides: {
        listAutoJobs: async () => ({ jobs: [job("one"), job("two")] }),
        requeueAutoJob: () => assert.fail("late accepted runs must not be requeued")
      },
      startRun: (payload) => { starts.push(payload); entered.resolve(); return submission.promise; }
    });
    f.manager.start();
    await entered.promise;
    const tick = f.manager.tick();
    if (action === "stop") f.manager.stop();
    else closing = true;
    submission.resolve({ id: "actual-backend-run-id" });
    await tick;
    assert.equal(starts.length, 1);
    assert.deepEqual(f.stops, ["actual-backend-run-id"]);
    assert.deepEqual(f.logs, []);
    f.manager.stop();
  });
}

test("closing before start or before the first microtask prevents service work", async () => {
  let closing = true;
  let lists = 0;
  const f = fixture({
    isClosing: () => closing,
    liveOverrides: { listAutoJobs: async () => { lists += 1; return { jobs: [job("one")] }; } }
  });
  f.manager.start();
  await f.manager.tick();
  assert.equal(f.timers.length, 0);
  closing = false;
  f.manager.start();
  closing = true;
  await f.manager.tick();
  assert.equal(lists, 0);
  assert.deepEqual(f.starts, []);
  f.manager.stop();
});

test("restart invalidates pending listings and callbacks from the previous generation", async () => {
  const listing = deferred();
  const entered = deferred();
  let lists = 0;
  const f = fixture({ liveOverrides: {
    listAutoJobs: () => {
      lists += 1;
      if (lists === 1) { entered.resolve(); return listing.promise; }
      return Promise.resolve({ jobs: [job("new")] });
    }
  } });
  f.manager.start();
  await entered.promise;
  const oldTick = f.manager.tick();
  f.manager.stop();
  f.manager.start();
  f.timers[0].callback();
  assert.equal(lists, 1);
  listing.resolve({ jobs: [job("stale")] });
  await oldTick;
  assert.deepEqual(f.starts, []);
  await f.manager.tick();
  assert.equal(lists, 2);
  assert.deepEqual(f.starts.map((payload) => payload.auto_video_id), ["new"]);
  f.timers[0].callback();
  assert.equal(lists, 2);
  f.manager.stop();
});

test("restart waits for stale submission cleanup before fetching new jobs", async () => {
  const submission = deferred();
  const entered = deferred();
  const cleanup = deferred();
  const cleanupEntered = deferred();
  let lists = 0;
  const stops = [];
  const starts = [];
  const f = fixture({
    liveOverrides: {
      listAutoJobs: async () => { lists += 1; return { jobs: [job(lists === 1 ? "old" : "new")] }; },
      stopRun: (id) => { stops.push(id); cleanupEntered.resolve(); return cleanup.promise; }
    },
    startRun: (payload) => {
      starts.push(payload.auto_video_id);
      if (starts.length === 1) { entered.resolve(); return submission.promise; }
      return Promise.resolve({ id: "new-run" });
    }
  });
  f.manager.start();
  await entered.promise;
  const oldTick = f.manager.tick();
  f.manager.stop();
  f.manager.start();
  submission.resolve({ id: "old-accepted-run" });
  await cleanupEntered.promise;
  f.timers[1].callback();
  assert.equal(lists, 1);
  assert.deepEqual(starts, ["old"]);
  assert.deepEqual(stops, ["old-accepted-run"]);
  cleanup.resolve({ id: "old-accepted-run", status: "stopped" });
  await oldTick;
  await f.manager.tick();
  assert.equal(lists, 2);
  assert.deepEqual(starts, ["old", "new"]);
  f.manager.stop();
});

test("a rejected submission after stop produces no start, stop, requeue or stale error log", async () => {
  const submission = deferred();
  const entered = deferred();
  const f = fixture({
    liveOverrides: { listAutoJobs: async () => ({ jobs: [job("one")] }) },
    startRun: () => { entered.resolve(); return submission.promise; }
  });
  f.manager.start();
  await entered.promise;
  const tick = f.manager.tick();
  f.manager.stop();
  submission.reject(new Error("private request details"));
  await tick;
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.logs, []);
});

for (const reason of ["busy", "file-transcription"]) {
  test(`409 / ${reason} leaves jobs queued without noisy errors`, async () => {
    let busy = true;
    const starts = [];
    const f = fixture({
      liveOverrides: { listAutoJobs: async () => ({ jobs: [job("one"), job("two")] }) },
      startRun: (payload) => {
        starts.push(payload.auto_video_id);
        if (busy) throw Object.assign(new Error("file guard"), { statusCode: 409, reason });
        return Promise.resolve({ id: `accepted-${payload.auto_video_id}` });
      }
    });
    f.manager.start();
    await f.manager.tick();
    assert.deepEqual(starts, ["one"]);
    assert.deepEqual(f.logs, []);
    busy = false;
    await f.manager.tick();
    assert.deepEqual(starts, ["one", "one", "two"]);
    assert.deepEqual(f.stops, []);
    f.manager.stop();
  });
}

test("automatic starts use the actual execution coordinator's file reservation gate", async () => {
  const file = deferred();
  const created = [];
  const liveService = {
    hasActiveRuns: async () => false,
    createRun: async (payload) => { created.push(payload); return { id: "backend-run" }; }
  };
  const execution = createExecutionCoordinator({ liveService });
  const fileTask = execution.beginFile(() => file.promise);
  const f = fixture({
    liveOverrides: { listAutoJobs: async () => ({ jobs: [job("one")] }) },
    startRun: (payload) => execution.startLive(payload)
  });
  try {
    f.manager.start();
    await f.manager.tick();
    assert.deepEqual(created, []);
    assert.deepEqual(f.logs, []);
    file.resolve();
    await fileTask;
    await f.manager.tick();
    assert.equal(created.length, 1);
    assert.equal(created[0].auto_video_id, "one");
  } finally {
    f.manager.stop();
    file.resolve();
    await fileTask;
  }
});

test("timeouts retry the same backend video identity without inventing run IDs", async () => {
  const pending = job("one");
  const payloads = [];
  let timedOut = true;
  const f = fixture({
    liveOverrides: { listAutoJobs: async () => ({ jobs: [pending] }) },
    startRun: async (payload) => {
      payloads.push(payload);
      if (timedOut) throw new Error("request timed out after acceptance");
      return { id: "original-backend-run" };
    }
  });
  f.manager.start();
  await f.manager.tick();
  timedOut = false;
  await f.manager.tick();
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads[0], payloads[1]);
  assert.equal(payloads[1].auto_video_id, "one");
  assert.equal(Object.hasOwn(payloads[1], "run_id"), false);
  assert.deepEqual(f.stops, []);
  f.manager.stop();
});

test("one failed job does not block the second, and failed attempts count toward the bound", async () => {
  const starts = [];
  const f = fixture({
    liveOverrides: { listAutoJobs: async () => ({ jobs: [job("one"), job("two"), job("three")] }) },
    startRun: async (payload) => {
      starts.push(payload.auto_video_id);
      if (payload.auto_video_id === "one") throw new Error("request failed");
      return { id: "second-run" };
    }
  });
  f.manager.start();
  await f.manager.tick();
  assert.deepEqual(starts, ["one", "two"]);
  assert.equal(f.logs.length, 1);
  f.manager.stop();
});

test("a three-slot engine admits three automatically discovered jobs per tick", async () => {
  const starts = [];
  const f = fixture({
    liveOverrides: { listAutoJobs: async () => ({ max_captures: 3, jobs: [job("one"), job("two"), job("three"), job("four")] }) },
    startRun: async (payload) => { starts.push(payload.auto_video_id); return { id: payload.auto_video_id }; }
  });
  f.manager.start();
  await f.manager.tick();
  assert.deepEqual(starts, ["one", "two", "three"]);
  f.manager.stop();
});

test("startup and timer errors are caught, fixed and throttled across restart", async (t) => {
  let now = 100000;
  t.mock.method(Date, "now", () => now);
  let failing = true;
  const f = fixture({ liveOverrides: {
    listAutoJobs: () => {
      if (failing) throw new Error("secret URL, token, and video title");
      return Promise.resolve({ jobs: [] });
    }
  } });
  f.manager.start();
  await f.manager.tick();
  assert.equal(f.logs.length, 1);
  const message = f.logs[0];
  assert.doesNotMatch(message, /secret|token|video title/);
  for (let i = 0; i < 3; i += 1) {
    f.timers[0].callback();
    await f.manager.tick();
  }
  f.manager.stop();
  f.manager.start();
  await f.manager.tick();
  assert.deepEqual(f.logs, [message]);
  now += 29999;
  await f.manager.tick();
  assert.equal(f.logs.length, 1);
  now += 1;
  await f.manager.tick();
  assert.deepEqual(f.logs, [message, message]);
  failing = false;
  await f.manager.tick();
  f.manager.stop();
});

test("rejected listing releases the lock and does not prevent a later successful tick", async () => {
  let failing = true;
  const f = fixture({ liveOverrides: {
    listAutoJobs: async () => {
      if (failing) throw new Error("offline");
      return { jobs: [job("one")] };
    }
  } });
  f.manager.start();
  await f.manager.tick();
  failing = false;
  await f.manager.tick();
  assert.equal(f.starts.length, 1);
  f.manager.stop();
});

test("malformed queue and accepted responses report fixed errors without fabricated IDs", async () => {
  let validList = false;
  const f = fixture({
    liveOverrides: { listAutoJobs: async () => validList ? { jobs: [job("one")] } : { jobs: null } },
    startRun: async () => ({ status: "capturing" })
  });
  f.manager.start();
  await f.manager.tick();
  validList = true;
  await f.manager.tick();
  assert.equal(f.logs.length, 1);
  assert.deepEqual(f.stops, []);
  f.manager.stop();
});

test("failed late-run cleanup releases the tick lock, logs safely and never requeues", async () => {
  const submission = deferred();
  const entered = deferred();
  const stops = [];
  let lists = 0;
  const f = fixture({
    liveOverrides: {
      listAutoJobs: async () => { lists += 1; return { jobs: lists === 1 ? [job("one")] : [] }; },
      stopRun: async (id) => { stops.push(id); throw new Error("private stop details"); },
      requeueAutoJob: () => assert.fail("cleanup failure must not requeue the video")
    },
    startRun: () => { entered.resolve(); return submission.promise; }
  });
  f.manager.start();
  await entered.promise;
  const tick = f.manager.tick();
  f.manager.stop();
  submission.resolve({ id: "real-run-id" });
  await tick;
  assert.deepEqual(stops, ["real-run-id"]);
  assert.equal(f.logs.length, 1);
  assert.doesNotMatch(f.logs[0], /private stop details/);
  f.manager.start();
  await f.manager.tick();
  assert.equal(lists, 2);
  assert.deepEqual(stops, ["real-run-id"]);
  f.manager.stop();
});

test("a throwing log callback cannot reject startup, timer ticks or block future work", async () => {
  let failing = true;
  const f = fixture({
    liveOverrides: { listAutoJobs: async () => {
      if (failing) throw new Error("offline");
      return { jobs: [job("one")] };
    } },
    onLog: () => { throw new Error("logger unavailable"); }
  });
  f.manager.start();
  await f.manager.tick();
  f.timers[0].callback();
  await f.manager.tick();
  failing = false;
  await f.manager.tick();
  assert.equal(f.starts.length, 1);
  f.manager.stop();
});
