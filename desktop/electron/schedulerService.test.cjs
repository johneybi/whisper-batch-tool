const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const {
  validateSchedulePayload,
  createSchedulerManager
} = require("./schedulerService.cjs");
const { createExecutionCoordinator } = require("./executionCoordinator.cjs");
const { createUpcomingLiveProbe } = require("./upcomingLiveProbe.cjs");

const VIDEO_ID = "dQw4w9WgXcQ";

function deferred() {
  let resolve;
  const promise = new Promise((ok) => { resolve = ok; });
  return { promise, resolve };
}

function schedulePayload(overrides = {}) {
  return {
    source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    type: "time",
    scheduled_at: "2000-01-01T00:00:00.000Z",
    max_minutes: 60,
    ...overrides
  };
}

function schedulerFixture({ liveOverrides = {}, fsOverrides = {}, startRun, probeUpcoming, probeIntervalMs = 0 } = {}) {
  const storage = {};
  const stopped = [];
  const logs = [];
  const liveService = {
    hasActiveRuns: async () => false,
    createRun: async () => ({ id: "live_run_123" }),
    listRuns: async () => [],
    stopRun: async (id) => { stopped.push(id); return { id, status: "stopped" }; },
    ...liveOverrides
  };
  const manager = createSchedulerManager({
    liveService,
    startRun,
    probeUpcoming: probeUpcoming ?? (() => { assert.fail("Unexpected real broadcast probe"); }),
    probeIntervalMs,
    storagePath: "dummy/schedules.json",
    fsImpl: {
      existsSync: (p) => Object.hasOwn(storage, p),
      readFileSync: (p) => storage[p],
      writeFileSync: (p, data) => { storage[p] = data; },
      mkdirSync: () => undefined,
      ...fsOverrides
    },
    onLog: (message) => logs.push(message)
  });
  return { manager, liveService, stopped, logs };
}

function addRunningSchedule(manager) {
  const row = manager.createSchedule(schedulePayload({ max_minutes: 0 }));
  const running = { ...row, status: "running", live_run_id: "existing_run", started_at: row.created_at };
  manager.saveSchedules(manager.listSchedules().map((item) => item.id === row.id ? running : item));
  return running;
}

test("validateSchedulePayload validates time schedule correctly", () => {
  const future = new Date(Date.now() + 60000).toISOString();
  const payload = {
    source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    type: "time",
    scheduled_at: future,
    max_minutes: 30,
    chunk_seconds: 10,
    start_from_beginning: true
  };
  const validated = validateSchedulePayload(payload);
  assert.equal(validated.source_url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(validated.type, "time");
  assert.equal(validated.scheduled_at, future);
  assert.equal(validated.max_minutes, 30);
  assert.equal(validated.chunk_seconds, 10);
});

test("validateSchedulePayload rejects missing scheduled_at for time type", () => {
  assert.throws(() => {
    validateSchedulePayload({
      source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      type: "time"
    });
  }, /start date and time is required/);
});

test("validateSchedulePayload accepts upcoming type without scheduled_at", () => {
  const validated = validateSchedulePayload({
    source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    type: "upcoming",
    max_minutes: 60
  });
  assert.equal(validated.type, "upcoming");
  assert.equal(validated.scheduled_at, null);
});

test("createSchedulerManager manages lifecycle correctly", async () => {
  const mockStorage = {};
  const mockFs = {
    existsSync: (p) => Boolean(mockStorage[p]),
    readFileSync: (p) => mockStorage[p] || "[]",
    writeFileSync: (p, data) => { mockStorage[p] = data; },
    mkdirSync: () => undefined
  };

  let runStarted = null;
  const mockLiveService = {
    createRun: async (payload) => {
      runStarted = payload;
      return { id: "live_run_123" };
    },
    listRuns: async () => [{ id: "live_run_123", status: "capturing" }],
    stopRun: async () => ({ id: "live_run_123", status: "stopped" })
  };

  const manager = createSchedulerManager({
    liveService: mockLiveService,
    storagePath: "dummy/schedules.json",
    fsImpl: mockFs,
    onLog: () => undefined
  });

  const created = manager.createSchedule({
    source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    type: "time",
    scheduled_at: new Date(Date.now() - 1000).toISOString(),
    max_minutes: 60,
    chunk_seconds: 10
  });

  assert.equal(created.status, "pending");
  assert.equal(manager.listSchedules().length, 1);

  // Tick should trigger start
  await manager.tick();
  const schedulesAfterTick = manager.listSchedules();
  assert.equal(schedulesAfterTick[0].status, "running");
  assert.equal(schedulesAfterTick[0].live_run_id, "live_run_123");
  assert.ok(runStarted);

  // Cancel schedule
  manager.cancelSchedule(created.id);
  assert.equal(manager.listSchedules()[0].status, "cancelled");

  // Delete schedule
  manager.deleteSchedule(created.id);
  assert.equal(manager.listSchedules().length, 0);
});

test("scheduled starts use the same file reservation gate as manual starts", async () => {
  let createdRuns = 0;
  const fixture = schedulerFixture({ liveOverrides: {
    createRun: async () => { createdRuns += 1; return { id: "live_run_123" }; }
  } });
  const gate = createExecutionCoordinator({ liveService: fixture.liveService });
  const manager = createSchedulerManager({
    liveService: fixture.liveService,
    startRun: (payload) => gate.startLive(payload),
    storagePath: "gate/schedules.json",
    fsImpl: (() => {
      const storage = {};
      return {
        existsSync: (p) => Object.hasOwn(storage, p),
        readFileSync: (p) => storage[p],
        writeFileSync: (p, data) => { storage[p] = data; },
        mkdirSync: () => undefined
      };
    })()
  });
  const schedule = manager.createSchedule(schedulePayload());
  const work = deferred();
  const fileTask = gate.beginFile(() => work.promise);
  try {
    await manager.tick();
    assert.equal(createdRuns, 0);
    assert.equal(manager.listSchedules()[0].status, "pending");
    assert.throws(() => gate.startLive({}), { statusCode: 409 });
  } finally {
    work.resolve();
    await fileTask;
  }
  await manager.tick();
  assert.equal(createdRuns, 1);
  assert.equal(manager.listSchedules().find((item) => item.id === schedule.id).status, "running");
});

test("cancellation during run listing prevents a pending schedule from starting", async () => {
  const listing = deferred();
  let starts = 0;
  const { manager } = schedulerFixture({ liveOverrides: {
    listRuns: () => listing.promise,
    createRun: async () => { starts += 1; return { id: "late_run" }; }
  } });
  addRunningSchedule(manager);
  const schedule = manager.createSchedule(schedulePayload());
  const tick = manager.tick();
  manager.cancelSchedule(schedule.id);
  listing.resolve([]);
  await tick;
  assert.equal(starts, 0);
  assert.equal(manager.listSchedules()[0].status, "cancelled");
});

test("deletion during run listing is not resurrected", async () => {
  const listing = deferred();
  let starts = 0;
  const { manager } = schedulerFixture({ liveOverrides: {
    listRuns: () => listing.promise,
    createRun: async () => { starts += 1; return { id: "late_run" }; }
  } });
  const running = addRunningSchedule(manager);
  const schedule = manager.createSchedule(schedulePayload());
  const tick = manager.tick();
  manager.deleteSchedule(schedule.id);
  listing.resolve([]);
  await tick;
  assert.equal(starts, 0);
  assert.deepEqual(manager.listSchedules(), [running]);
});

test("cancellation during creation is preserved and the late run is stopped", async () => {
  const entered = deferred();
  const creation = deferred();
  const { manager, stopped } = schedulerFixture({ liveOverrides: {
    createRun: () => { entered.resolve(); return creation.promise; }
  } });
  const schedule = manager.createSchedule(schedulePayload());
  const tick = manager.tick();
  await entered.promise;
  manager.cancelSchedule(schedule.id);
  creation.resolve({ id: "late_run" });
  await tick;
  assert.equal(manager.listSchedules()[0].status, "cancelled");
  assert.deepEqual(stopped, ["late_run"]);
});

test("deletion during creation stops the late run without recreating the schedule", async () => {
  const entered = deferred();
  const creation = deferred();
  const { manager, stopped } = schedulerFixture({ liveOverrides: {
    createRun: () => { entered.resolve(); return creation.promise; }
  } });
  const schedule = manager.createSchedule(schedulePayload());
  const tick = manager.tick();
  await entered.promise;
  manager.deleteSchedule(schedule.id);
  creation.resolve({ id: "late_run" });
  await tick;
  assert.deepEqual(manager.listSchedules(), []);
  assert.deepEqual(stopped, ["late_run"]);
});

test("new schedules added during creation survive the running-state update", async () => {
  const entered = deferred();
  const creation = deferred();
  const { manager } = schedulerFixture({ liveOverrides: {
    createRun: () => { entered.resolve(); return creation.promise; }
  } });
  const first = manager.createSchedule(schedulePayload());
  const tick = manager.tick();
  await entered.promise;
  const second = manager.createSchedule(schedulePayload({ scheduled_at: "2100-01-01T00:00:00.000Z" }));
  creation.resolve({ id: "first_run" });
  await tick;
  const schedules = manager.listSchedules();
  assert.equal(schedules.length, 2);
  assert.equal(schedules.find((item) => item.id === first.id).status, "running");
  assert.equal(schedules.find((item) => item.id === second.id).status, "pending");
});

test("a cancellation and new schedule survive an awaited maximum-duration stop", async () => {
  const entered = deferred();
  const stopping = deferred();
  const { manager } = schedulerFixture({ liveOverrides: {
    stopRun: () => { entered.resolve(); return stopping.promise; }
  } });
  const schedule = manager.createSchedule(schedulePayload({ max_minutes: 1 }));
  manager.saveSchedules([{
    ...schedule,
    status: "running",
    live_run_id: "existing_run",
    started_at: "2000-01-01T00:00:00.000Z"
  }]);
  const tick = manager.tick();
  await entered.promise;
  manager.cancelSchedule(schedule.id);
  const added = manager.createSchedule(schedulePayload({ scheduled_at: "2100-01-01T00:00:00.000Z" }));
  stopping.resolve({ id: "existing_run", status: "stopped" });
  await tick;
  const schedules = manager.listSchedules();
  assert.equal(schedules.find((item) => item.id === schedule.id).status, "cancelled");
  assert.equal(schedules.find((item) => item.id === added.id).status, "pending");
});

test("a failed maximum-duration stop is not reported as completed", async () => {
  const { manager, logs } = schedulerFixture({ liveOverrides: {
    stopRun: async () => { throw new Error("stop unavailable"); }
  } });
  const schedule = manager.createSchedule(schedulePayload({ max_minutes: 1 }));
  manager.saveSchedules([{
    ...schedule,
    status: "running",
    live_run_id: "existing_run",
    started_at: "2000-01-01T00:00:00.000Z"
  }]);
  await manager.tick();
  assert.equal(manager.listSchedules()[0].status, "running");
  assert.ok(logs.some((message) => message.includes("stop unavailable")));
});

test("stopping during run listing prevents pending starts", async () => {
  const listing = deferred();
  let starts = 0;
  const { manager } = schedulerFixture({ liveOverrides: {
    listRuns: () => listing.promise,
    createRun: async () => { starts += 1; return { id: "late_run" }; }
  } });
  addRunningSchedule(manager);
  manager.createSchedule(schedulePayload());
  const tick = manager.tick();
  manager.stop();
  listing.resolve([]);
  await tick;
  await manager.tick();
  assert.equal(starts, 0);
  assert.equal(manager.listSchedules()[0].status, "pending");
});

test("stopping during creation stops the late run without adopting it", async () => {
  const entered = deferred();
  const creation = deferred();
  const { manager, stopped } = schedulerFixture({ liveOverrides: {
    createRun: () => { entered.resolve(); return creation.promise; }
  } });
  manager.createSchedule(schedulePayload());
  const tick = manager.tick();
  await entered.promise;
  manager.stop();
  creation.resolve({ id: "late_run" });
  await tick;
  assert.equal(manager.listSchedules()[0].status, "pending");
  assert.deepEqual(stopped, ["late_run"]);
});

test("failed persistence surfaces errors and cleans a newly created run", async () => {
  const { manager, stopped, logs } = schedulerFixture({ fsOverrides: {
    writeFileSync: () => { throw new Error("disk full"); }
  } });
  assert.throws(() => manager.createSchedule(schedulePayload()), /disk full/);
  assert.deepEqual(manager.listSchedules(), []);

  // This fixture starts with a saved pending row; every subsequent write fails.
  const pending = { ...schedulePayload(), id: "saved", status: "pending", live_run_id: null };
  const saved = schedulerFixture({ fsOverrides: {
    existsSync: () => true,
    readFileSync: () => JSON.stringify([pending]),
    writeFileSync: () => { throw new Error("disk full"); }
  } });
  await saved.manager.tick();
  assert.deepEqual(saved.stopped, ["live_run_123"]);
  assert.equal(saved.manager.listSchedules()[0].status, "pending");
  assert.ok(saved.logs.some((message) => message.includes("disk full")));
  assert.equal(stopped.length, 0);
  assert.ok(logs.some((message) => message.includes("disk full")));
});

test("upcoming waits through delayed, post-live, and transient results without starting the engine", async (t) => {
  let now = 100000;
  t.mock.method(Date, "now", () => now);
  const projectRoot = path.resolve("fixture/live-engine");
  const executable = path.resolve(projectRoot, "..", "native-engine", "runtime", "youtube-source.exe");
  const states = ["is_upcoming", "network error", "is_upcoming", "post_live", "not_live", "is_live"];
  let probes = 0;
  const probeUpcoming = createUpcomingLiveProbe({
    projectRoot,
    platform: "win32",
    existsSync: (file) => file === executable,
    execFileImpl: async (binary, args, options) => {
      probes += 1;
      assert.equal(binary, executable);
      assert.deepEqual(args, ["probe", `https://www.youtube.com/watch?v=${VIDEO_ID}`]);
      assert.ok(options.signal instanceof AbortSignal);
      const status = states.shift();
      if (status === "network error") throw new Error("temporary network failure");
      return { stdout: JSON.stringify({ id: VIDEO_ID, live_status: status }) };
    }
  });
  const submitted = [];
  let listings = 0;
  const { manager, logs } = schedulerFixture({
    probeUpcoming,
    probeIntervalMs: 15000,
    liveOverrides: { listRuns: async () => { listings += 1; return []; } },
    startRun: async (payload) => { submitted.push(payload); return { id: "confirmed_run" }; }
  });
  const schedule = manager.createSchedule(schedulePayload({ type: "upcoming", start_from_beginning: true }));

  for (let check = 1; check <= 5; check += 1) {
    await manager.tick();
    await manager.tick();
    assert.equal(probes, check);
    assert.equal(manager.listSchedules()[0].status, "pending");
    assert.equal(submitted.length, 0);
    assert.equal(listings, 0);
    now += 15000;
  }
  assert.ok(logs.some((message) => message.includes("다시 확인")));
  await manager.tick();
  await manager.tick();
  assert.equal(probes, 6);
  assert.equal(listings, 1);
  assert.deepEqual(submitted, [{
    source_url: schedule.source_url, title: null, chunk_seconds: 30, start_from_beginning: true
  }]);
  assert.equal(manager.listSchedules()[0].live_run_id, "confirmed_run");
});

test("an upcoming probe bounds the lifetime of its metadata subprocess", async () => {
  const run = promisify(execFile);
  const probeUpcoming = createUpcomingLiveProbe({
    existsSync: () => true,
    timeoutMs: 150,
    execFileImpl: (binary, _args, options) => {
      assert.match(path.basename(binary), /^youtube-source(?:\.exe)?$/);
      return run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options);
    }
  });
  await assert.rejects(probeUpcoming(schedulePayload().source_url), /시간이 초과/);
});

test("an upcoming start deferred by the execution gate requires fresh live confirmation", async () => {
  let attempts = 0;
  const observations = [VIDEO_ID, null, VIDEO_ID];
  const fixture = schedulerFixture({
    probeUpcoming: async () => observations.shift(),
    startRun: (payload) => gate.startLive(payload),
    liveOverrides: { createRun: async () => { attempts += 1; return { id: "confirmed_run" }; } }
  });
  const { manager, liveService } = fixture;
  const gate = createExecutionCoordinator({ liveService });
  const work = deferred();
  const fileTask = gate.beginFile(() => work.promise);
  manager.createSchedule(schedulePayload({ type: "upcoming" }));
  try {
    await manager.tick();
    assert.equal(manager.listSchedules()[0].status, "pending");
  } finally {
    work.resolve();
    await fileTask;
  }
  await manager.tick();
  assert.equal(attempts, 0);
  await manager.tick();
  assert.equal(attempts, 1);
  assert.equal(manager.listSchedules()[0].status, "running");
});

for (const operation of ["cancel", "delete", "stop"]) {
  test(`${operation} during an upcoming probe aborts it and ignores a late live result`, async () => {
    const provideResult = deferred();
    let probeSignal;
    let starts = 0;
    const { manager } = schedulerFixture({
      probeUpcoming: (_url, { signal }) => { probeSignal = signal; return provideResult.promise; },
      startRun: async () => { starts += 1; return { id: "late_run" }; }
    });
    const schedule = manager.createSchedule(schedulePayload({ type: "upcoming" }));
    const checking = manager.tick();
    if (operation === "cancel") manager.cancelSchedule(schedule.id);
    if (operation === "delete") manager.deleteSchedule(schedule.id);
    if (operation === "stop") manager.stop();
    assert.equal(probeSignal.aborted, true);
    provideResult.resolve(VIDEO_ID);
    await checking;
    await manager.tick();
    assert.equal(starts, 0);
    const expectedStatus = { cancel: "cancelled", delete: undefined, stop: "pending" };
    assert.equal(manager.listSchedules()[0]?.status, expectedStatus[operation]);
  });
}

test("a slow upcoming probe leaves due time schedules and run reconciliation responsive", async () => {
  const provideResult = deferred();
  let probes = 0;
  const { manager } = schedulerFixture({
    probeUpcoming: () => { probes += 1; return provideResult.promise; },
    liveOverrides: { listRuns: async () => [{ id: "existing_run", status: "completed" }] }
  });
  const upcoming = manager.createSchedule(schedulePayload({ type: "upcoming" }));
  const checking = manager.tick();
  try {
    const running = addRunningSchedule(manager);
    const timed = manager.createSchedule(schedulePayload());
    await manager.tick();
    const schedules = new Map(manager.listSchedules().map((item) => [item.id, item.status]));
    assert.equal(schedules.get(upcoming.id), "pending");
    assert.equal(schedules.get(timed.id), "running");
    assert.equal(schedules.get(running.id), "completed");
    assert.equal(probes, 1);
  } finally {
    provideResult.resolve(null);
    await checking;
  }
});

test("upcoming aliases and channel links for one live video do not submit duplicates", async () => {
  const submitted = [];
  const { manager } = schedulerFixture({
    probeUpcoming: async () => VIDEO_ID,
    startRun: async (payload) => { submitted.push(payload); return { id: "one_run" }; }
  });
  const direct = manager.createSchedule(schedulePayload({ type: "upcoming" }));
  const alias = manager.createSchedule(schedulePayload({ type: "upcoming", source_url: `https://youtu.be/${VIDEO_ID}?t=40` }));
  assert.deepEqual(alias, direct);
  const channel = manager.createSchedule(schedulePayload({ type: "upcoming", source_url: "https://www.youtube.com/@fixture/live" }));

  await Promise.all([manager.tick(), manager.tick()]);
  await manager.tick();
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].source_url, direct.source_url);
  const schedules = new Map(manager.listSchedules().map((item) => [item.id, item]));
  assert.equal(schedules.get(channel.id).status, "running");
  assert.equal(schedules.get(direct.id).status, "cancelled");
});
