const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { createSchedulerManager } = require("./schedulerService.cjs");

function deferred() {
  let resolve;
  const promise = new Promise((ok) => { resolve = ok; });
  return { promise, resolve };
}

// Load the actual main-process entry points without opening windows, HTTP,
// subprocesses, or the on-disk scheduler. Only external boundaries are mocked.
function mainFixture(liveOverrides = {}, { platform = process.platform, holdWorkers = false, extensionManager = null } = {}) {
  const handlers = new Map();
  const appEvents = new Map();
  const workers = [];
  const treeKillers = [];
  const signals = [];
  const cancelTimers = new Map();
  const runs = [];
  const storage = {};
  const clipboardWrites = [];
  const shellOpens = [];
  let liveOptions;
  let scheduler;
  let bridgeHandlers;
  let quitRequests = 0;
  const liveService = {
    hasActiveRuns: async () => runs.length > 0,
    createRun: async (payload) => { const run = { id: "live_run", ...payload }; runs.push(run); return run; },
    listRuns: async () => runs,
    listAutoJobs: async () => ({ jobs: [] }),
    stopRun: async () => undefined,
    shutdown: () => undefined,
    ...liveOverrides
  };
  const electron = {
    clipboard: { writeText: (text) => { clipboardWrites.push(text); } },
    shell: { openPath: async (target) => { shellOpens.push(target); return ""; } },
    app: {
      whenReady: () => ({ then: () => undefined }),
      on: (event, callback) => appEvents.set(event, callback),
      quit: () => { quitRequests += 1; },
      getPath: () => __dirname
    },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) }
  };
  const overrides = {
    electron,
    "./productIdentity.cjs": { ...require("./productIdentity.cjs"), configureProductStorage: () => undefined },
    "node:child_process": { spawn: (command, args, options) => {
      const child = new EventEmitter();
      if (path.basename(command) === "taskkill.exe") {
        treeKillers.push({ child, args });
        return child;
      }
      child.pid = 1234 + workers.length;
      child.detached = options.detached;
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => undefined;
      child.stderr = new EventEmitter();
      child.stderr.setEncoding = () => undefined;
      child.stdin = new EventEmitter();
      child.stdin.write = () => undefined;
      child.cancelRequests = [];
      child.stdin.end = (message) => {
        child.cancelRequests.push(message);
        if (!holdWorkers) queueMicrotask(() => child.emit("close", null, "SIGTERM"));
      };
      child.kill = () => child.emit("close", null, "SIGTERM");
      workers.push(child);
      return child;
    } },
    "./liveService.cjs": { createLiveServiceManager: (options) => { liveOptions = options; return liveService; } },
    "./schedulerService.cjs": { createSchedulerManager: (options) => {
      scheduler = createSchedulerManager({
        ...options,
        storagePath: "memory/schedules.json",
        fsImpl: {
          existsSync: (p) => Object.hasOwn(storage, p),
          readFileSync: (p) => storage[p],
          writeFileSync: (p, value) => { storage[p] = value; },
          mkdirSync: () => undefined
        }
      });
      return scheduler;
    } },
    "./agentBridge.cjs": { createAgentBridge: ({ handlers: provided }) => {
      bridgeHandlers = provided;
      return { start: async () => undefined, stop: async () => undefined };
    } }
  };
  if (extensionManager) overrides["./extensions.cjs"] = { createExtensionManager: () => extensionManager };
  const context = vm.createContext({
    require: (id) => Object.hasOwn(overrides, id) ? overrides[id] : require(id),
    __dirname,
    process: { env: {}, platform, kill: (...args) => signals.push(args) },
    AbortController,
    setTimeout: (callback) => {
      const timer = Symbol();
      cancelTimers.set(timer, callback);
      return timer;
    },
    clearTimeout: (timer) => cancelTimers.delete(timer),
    setInterval,
    clearInterval
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "main.cjs"), "utf8"), context);
  return {
    ipc: (channel, ...payload) => handlers.get(channel)(null, ...payload),
    setWindow: (window) => { context.testWindow = window; vm.runInContext("mainWindow = testWindow", context); },
    liveLog: (message) => liveOptions.onLog(message),
    clipboardWrites,
    shellOpens,
    scheduler,
    automatic: vm.runInContext("automaticTranscription", context),
    workers,
    treeKillers,
    signals,
    expireCancelGrace: () => {
      for (const [timer, callback] of cancelTimers) {
        cancelTimers.delete(timer);
        callback();
      }
    },
    runs,
    quit: () => {
      let prevented = false;
      appEvents.get("before-quit")({ preventDefault: () => { prevented = true; } });
      return prevented;
    },
    quitRequests: () => quitRequests,
    bridge: async () => { await vm.runInContext("startAgentBridge()", context); return bridgeHandlers; }
  };
}

const filePayload = { files: [path.join(__dirname, "fixture.wav")] };
const livePayload = { source_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" };

test("preload copies long transcript text through the actual native IPC handler", async () => {
  const fixture = mainFixture();
  let desktopApi;
  const electron = {
    contextBridge: { exposeInMainWorld: (_name, api) => { desktopApi = api; } },
    ipcRenderer: { invoke: (channel, text) => fixture.ipc(channel, text) }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "preload.cjs"), "utf8"), {
    require: () => electron,
    process: { argv: [] }
  });
  const text = `혁별이 방송\n\n${"한글 전사문\n".repeat(10000)}  `;
  try {
    await desktopApi.writeClipboardText(text);
    assert.deepEqual(fixture.clipboardWrites, [text]);
    await assert.rejects(desktopApi.writeClipboardText({ text }), /must be a string/);
    assert.equal(fixture.clipboardWrites.length, 1);
  } finally {
    fixture.quit();
  }
});

test("extension settings preload reaches the extension manager through IPC", async () => {
  const calls = [];
  const manager = {
    list: () => [{ id: "test-relay", installed: false }],
    install: async id => { calls.push(["install", id]); return { id, installed: true }; },
    setEnabled: (id, enabled) => { calls.push(["enabled", id, enabled]); return { id, enabled }; },
    guidePath: id => { calls.push(["guide", id]); return "local/extension/README.md"; },
    stop: () => {}
  };
  const fixture = mainFixture({}, { extensionManager: manager });
  let desktopApi;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "preload.cjs"), "utf8"), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, api) => { desktopApi = api; } },
      ipcRenderer: { invoke: (channel, ...args) => fixture.ipc(channel, ...args) }
    }),
    process: { argv: [] }
  });
  try {
    assert.equal((await desktopApi.listExtensions())[0].id, "test-relay");
    await desktopApi.installExtension("test-relay");
    await desktopApi.setExtensionEnabled("test-relay", true);
    await desktopApi.setExtensionEnabled("test-relay", false);
    await desktopApi.openExtensionGuide("test-relay");
    assert.deepEqual(calls, [["install","test-relay"],["enabled","test-relay",true],["enabled","test-relay",false],["guide","test-relay"]]);
    assert.deepEqual(fixture.shellOpens, ["local/extension/README.md"]);
  } finally {
    fixture.quit();
  }
});

test("automatic video jobs use the same file reservation as manual and scheduled runs", async () => {
  const fixture = mainFixture({ listAutoJobs: async () => ({ jobs: [
    { video_id: "AbCdEf012_-", source_url: "https://youtu.be/AbCdEf012_-", title: "live" }
  ] }) });
  const fileTask = fixture.ipc("transcription:start", filePayload);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    fixture.automatic.start();
    await new Promise((resolve) => setImmediate(resolve));
    await fixture.automatic.tick();
    assert.equal(fixture.runs.length, 0);
    await fixture.ipc("transcription:cancel");
    await fileTask;
    await fixture.automatic.tick();
    assert.equal(fixture.runs.length, 1);
    assert.equal(fixture.runs[0].auto_video_id, "AbCdEf012_-");
  } finally {
    fixture.quit();
  }
});

test("manual and scheduled live IPC respect the file worker reservation", async () => {
  const probe = deferred();
  const fixture = mainFixture({ hasActiveRuns: () => probe.promise });
  const schedule = await fixture.ipc("schedule:create", {
    ...livePayload,
    type: "time",
    scheduled_at: "2000-01-01T00:00:00Z"
  });
  const fileTask = fixture.ipc("transcription:start", filePayload);
  try {
    await assert.rejects(fixture.ipc("live:start", livePayload), { statusCode: 409 });
    await fixture.scheduler.tick();
    assert.equal(fixture.runs.length, 0);
    assert.equal(fixture.scheduler.listSchedules()[0].status, "pending");
    probe.resolve(false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fixture.workers.length, 1);
    await fixture.ipc("transcription:cancel");
    assert.equal((await fileTask).canceled, true);
    await fixture.scheduler.tick();
    assert.equal(fixture.runs.length, 1);
    assert.equal(fixture.scheduler.listSchedules().find((item) => item.id === schedule.id).status, "running");
  } finally {
    fixture.quit();
  }
});

test("live IPC reserves execution before its asynchronous create request", async () => {
  const creation = deferred();
  const fixture = mainFixture({ createRun: () => creation.promise });
  const liveTask = fixture.ipc("live:start", livePayload);
  try {
    await assert.rejects(fixture.ipc("transcription:start", filePayload), { statusCode: 409 });
    assert.equal(fixture.workers.length, 0);
    creation.resolve({ id: "live_run" });
    await liveTask;
  } finally {
    fixture.quit();
  }
});

test("agent submissions recheck live state instead of trusting a stale idle probe", async () => {
  let probes = 0;
  const fixture = mainFixture({ hasActiveRuns: async () => ++probes > 1 });
  const bridge = await fixture.bridge();
  try {
    const job = await bridge.submitTranscription({ requestId: "a".repeat(32), payload: filePayload });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(probes, 2);
    assert.equal(fixture.workers.length, 0);
    const result = bridge.getTranscription(job.jobId, 0);
    assert.equal(result.status, "failed");
    assert.match(result.error, /Live transcription is running/);
  } finally {
    fixture.quit();
  }
});

test("concurrent agent retries share one job and one file worker", async () => {
  const statusProbe = deferred();
  let probes = 0;
  const fixture = mainFixture({ hasActiveRuns: () => ++probes <= 2 ? statusProbe.promise : Promise.resolve(false) });
  const bridge = await fixture.bridge();
  const request = { requestId: "b".repeat(32), payload: filePayload };
  try {
    const first = bridge.submitTranscription(request);
    const retry = bridge.submitTranscription(request);
    statusProbe.resolve(false);
    const results = await Promise.all([first, retry]);
    assert.equal(results[0].jobId, results[1].jobId);
    assert.equal(fixture.workers.length, 1);
    await fixture.ipc("transcription:cancel");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(bridge.getTranscription(results[0].jobId, 0).status, "canceled");
  } finally {
    fixture.quit();
  }
});

test("cancel during the live probe prevents worker startup and releases the file reservation", async () => {
  const probe = deferred();
  const fixture = mainFixture({ hasActiveRuns: () => probe.promise });
  const fileTask = fixture.ipc("transcription:start", filePayload);
  const cancel = fixture.ipc("transcription:cancel");
  await assert.rejects(fixture.ipc("transcription:start", filePayload), { statusCode: 409 });
  await assert.rejects(fixture.ipc("live:start", livePayload), { statusCode: 409 });
  probe.resolve(false);
  assert.equal(await cancel, true);
  assert.equal((await fileTask).canceled, true);
  assert.equal(fixture.workers.length, 0);
  assert.equal(await fixture.ipc("transcription:cancel"), false);
  const retry = fixture.ipc("transcription:start", filePayload);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.workers.length, 1);
  await fixture.ipc("transcription:cancel");
  await retry;
  fixture.quit();
});

test("manual and agent cancellation await Windows tree cleanup and preserve completed output on retry", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "sorok-file-cancel-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const first = path.join(root, "first.wav");
  const second = path.join(root, "second.wav");
  const output = path.join(root, "first.txt");
  await fs.promises.writeFile(output, "completed fixture");

  const fixture = mainFixture({}, { platform: "win32", holdWorkers: true });
  const bridge = await fixture.bridge();
  const job = await bridge.submitTranscription({
    requestId: "c".repeat(32), payload: { files: [first, second] }
  });
  const [worker] = fixture.workers;
  worker.stdout.emit("data", [
    { type: "file-state", payload: { path: first, state: "done", outputFiles: [output] } },
    { type: "file-state", payload: { path: second, state: "running" } }
  ].map((message) => JSON.stringify(message) + "\n").join(""));

  const manualCancel = fixture.ipc("transcription:cancel");
  const agentCancel = bridge.cancelTranscription(job.jobId);
  assert.deepEqual(worker.cancelRequests, ["cancel\n"]);
  fixture.expireCancelGrace();
  assert.deepEqual(Array.from(fixture.treeKillers[0].args), ["/PID", String(worker.pid), "/T", "/F"]);
  worker.emit("close", 1);
  await assert.rejects(fixture.ipc("transcription:start", filePayload), { statusCode: 409 });
  await assert.rejects(fixture.ipc("live:start", livePayload), { statusCode: 409 });
  assert.equal(bridge.getTranscription(job.jobId, 0).status, "running");
  fixture.treeKillers[0].child.emit("close", 0);

  assert.equal(await manualCancel, true);
  assert.equal((await agentCancel).canceled, true);
  const canceledJob = bridge.getTranscription(job.jobId, 0);
  assert.equal(canceledJob.status, "canceled");
  assert.deepEqual(Array.from(canceledJob.result.successful_files), [first]);
  assert.ok(canceledJob.events.some(({ message }) =>
    message.type === "file-state" && message.payload.path === second && message.payload.state === "canceled"));

  const retry = fixture.ipc("transcription:start", { files: [second] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.workers.length, 2);
  assert.equal(await fixture.ipc("fs:readTextFile", output), "completed fixture");
  const retryWorker = fixture.workers[1];
  retryWorker.stdout.emit("data", JSON.stringify({ type: "done", payload: { successful_files: [second] } }) + "\n");
  retryWorker.emit("close", 0);
  assert.deepEqual(Array.from((await retry).successful_files), [second]);
  fixture.quit();
});

test("before-quit waits for file worker close", async () => {
  const fixture = mainFixture({}, { holdWorkers: true });
  const fileTask = fixture.ipc("transcription:start", filePayload);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.quit(), true);
  assert.equal(fixture.quitRequests(), 0);
  fixture.workers[0].emit("close", null, "SIGTERM");
  assert.equal((await fileTask).canceled, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fixture.quitRequests(), 1);
  assert.equal(fixture.quit(), false);
});

test("an unresponsive POSIX worker is stopped with its process group", async () => {
  const fixture = mainFixture({}, { platform: "darwin", holdWorkers: true });
  const fileTask = fixture.ipc("transcription:start", filePayload);
  await new Promise((resolve) => setImmediate(resolve));
  const [worker] = fixture.workers;
  assert.equal(worker.detached, true);
  const canceled = fixture.ipc("transcription:cancel");
  fixture.expireCancelGrace();
  assert.deepEqual(fixture.signals, [[-worker.pid, "SIGKILL"]]);
  await assert.rejects(fixture.ipc("transcription:start", filePayload), { statusCode: 409 });
  worker.emit("close", null, "SIGKILL");
  assert.equal(await canceled, true);
  assert.equal((await fileTask).canceled, true);
  fixture.quit();
});

test("late backend exit logs do not access a destroyed window", () => {
  const fixture = mainFixture();
  fixture.setWindow({ isDestroyed: () => true, get webContents() { throw new Error("destroyed window access"); } });
  assert.doesNotThrow(() => fixture.liveLog("Live service exited"));
});

test("live log delivery stops when application begins quitting", () => {
  const fixture = mainFixture();
  const received = [];
  fixture.setWindow({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (...args) => received.push(args) } });
  fixture.liveLog("ready");
  assert.equal(received.length, 1);
  fixture.quit();
  fixture.liveLog("Live service exited");
  assert.equal(received.length, 1);
});
