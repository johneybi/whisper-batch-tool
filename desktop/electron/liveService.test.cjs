const assert = require("node:assert/strict");
const net = require("node:net");
const { EventEmitter } = require("node:events");
const test = require("node:test");

const {
  createLiveServiceManager,
  findAvailableLocalPort,
  resolveLiveProjectRoot,
  validateLiveRunPayload
} = require("./liveService.cjs");

test("tray probes never start an engine and preserve an attached backend", async () => {
  let available = false;
  const service = createLiveServiceManager({
    env: {}, existsSync: () => true,
    spawnImpl: () => assert.fail("a status check must not spawn a process"),
    fetchImpl: async url => {
      if (!available) throw new Error("offline");
      if (!url.endsWith("/api/runs")) return { ok: false, status: 404, text: async () => "{}" };
      return { ok: true, text: async () => JSON.stringify([
        { id: "abc12345", status: "completed", transcript: "archive" },
        { id: "abc12346", status: "capturing", title: "Live", transcript: "private" }
      ]) };
    }
  });
  assert.equal((await service.getStatus()).state, "offline");
  available = true;
  assert.deepEqual(await service.getStatus(), {
    state: "running", owned: false, runs: [{ id: "abc12346", status: "capturing", title: "Live" }]
  });
  await assert.rejects(service.pause(() => false), /소록이 실행한/);
});

test("tray stop rechecks active runs and prevents automatic respawn until resume", async () => {
  let running = false;
  let starts = 0;
  let runs = [];
  const service = createLiveServiceManager({
    env: {}, existsSync: () => true, findAvailablePortImpl: async () => 43123,
    fetchImpl: async url => {
      if (!running) throw new Error("offline");
      assert.ok(url.endsWith("/api/runs/active/summary"));
      return { ok: true, text: async () => JSON.stringify(runs) };
    },
    spawnImpl() {
      starts += 1;
      running = true;
      const child = new EventEmitter();
      child.kill = () => {
        running = false;
        child.emit("exit", 0);
        return true;
      };
      return child;
    }
  });
  await service.initialize();
  runs = [{ id: "abc12345", status: "reconnecting" }];
  await assert.rejects(service.pause(() => false), /전사가 끝난 뒤/);
  runs = [];
  await assert.rejects(service.pause(() => true), /전사가 끝난 뒤/);
  assert.equal(running, true);
  await service.pause(() => false);
  assert.equal((await service.getStatus()).state, "paused");
  await assert.rejects(service.listRuns(), /시스템 트레이/);
  assert.equal(starts, 1);
  assert.equal((await service.resume()).running, true);
  assert.equal(starts, 2);
  service.shutdown();
});

test("live engine root always stays inside the product repository", () => {
  const internalRoot = resolveLiveProjectRoot();
  assert.match(internalRoot, /services[\\/]live-engine$/);
  assert.equal(resolveLiveProjectRoot(), internalRoot);
});

test("live payload validation accepts supported YouTube URLs", () => {
  assert.deepEqual(
    validateLiveRunPayload({
      source_url: "https://youtu.be/demo",
      chunk_seconds: 30,
      start_from_beginning: true
    }),
    {
      source_url: "https://youtu.be/demo",
      title: null,
      chunk_seconds: 30,
      start_from_beginning: true
    }
  );
});

test("live payload validation rejects non-YouTube sources and unsafe chunks", () => {
  assert.throws(() => validateLiveRunPayload({ source_url: "https://example.com/live" }), /Only YouTube/);
  assert.throws(
    () => validateLiveRunPayload({ source_url: "https://youtube.com/watch?v=demo", chunk_seconds: 2 }),
    /between 10 and 600/
  );
});

test("readiness explains a missing native runtime", () => {
  const manager = createLiveServiceManager({
    env: {},
    platform: "win32",
    existsSync: () => false,
    fetchImpl: async () => { throw new Error("offline"); }
  });
  assert.equal(manager.readiness().ready, false);
  assert.match(manager.readiness().detail, /Rust live engine is missing/);
  assert.doesNotMatch(manager.readiness().detail, /missing-live/);
});

test("automatic job calls preserve the video identity and authenticate only management calls", async () => {
  const calls = [];
  const manager = createLiveServiceManager({
    env: { WEBSUB_MANAGEMENT_TOKEN: "x".repeat(32) },
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, text: async () => JSON.stringify(url.endsWith("/api/asr") ? { backend: "cohere_nano", runtime: "rust" } : url.endsWith("/api/auto/jobs") ? { jobs: [] } : []) };
    }
  });
  await manager.listAutoJobs();
  await manager.createRun({ source_url: "https://youtu.be/AbCdEf012_-", auto_video_id: "AbCdEf012_-" });
  const management = calls.find((call) => call.url.endsWith("/api/auto/jobs"));
  const creation = calls.find((call) => call.options.method === "POST");
  assert.equal(management.options.headers.Authorization, `Bearer ${"x".repeat(32)}`);
  assert.equal(JSON.parse(creation.options.body).auto_video_id, "AbCdEf012_-");
  assert.equal(creation.options.headers.Authorization, management.options.headers.Authorization);
  assert.equal(calls[0].options.headers.Authorization, undefined);
  assert.throws(() => validateLiveRunPayload({ source_url: "https://youtu.be/demo", auto_video_id: "bad" }), /video ID/);
});

test("unconfigured automatic management does not initialize the backend", async () => {
  let requests = 0;
  const manager = createLiveServiceManager({ env: {}, fetchImpl: async () => { requests += 1; } });
  await assert.rejects(manager.listAutoJobs(), /token is not configured/);
  assert.equal(requests, 0);
});

test("GUI automation settings authenticate and never transmit the management token in a body", async () => {
  const calls = [];
  const config = { enabled: true, public_base_url: "https://relay.example", api_key: "private-key",
    management_token: "x".repeat(32) };
  const manager = createLiveServiceManager({ env: {}, getAutomationConfig: () => config,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return { ok: true, text: async () => url.endsWith("/api/asr") ? '{"backend":"cohere_nano","runtime":"rust"}' : url.endsWith("/api/runs") ? "[]" : '{"api_key_configured":true}' };
    }
  });
  await manager.configureAutomation(config);
  await manager.registerChannel("UC" + "a".repeat(22));
  await manager.disableChannel("UC" + "a".repeat(22));
  await manager.stopAutomaticVideo("AbCdEf012_-");
  const update = calls.find((call) => call.options.method === "PUT");
  assert.equal(update.options.headers.Authorization, `Bearer ${config.management_token}`);
  assert.deepEqual(JSON.parse(update.options.body), {
    enabled: true, public_base_url: config.public_base_url, api_key: config.api_key
  });
  assert.ok(!update.options.body.includes("management_token"));
  const previousCount = calls.length;
  await assert.rejects(manager.registerChannel("@handle"), /24자리/);
  await assert.rejects(manager.disableChannel("../bad"), /24자리/);
  await assert.rejects(manager.stopAutomaticVideo("../bad"), /영상 ID/);
  assert.equal(calls.length, previousCount);
});

test("concurrent initialization starts a single backend using the platform runtime", async () => {
  let spawned = 0;
  let launch;
  const portReady = new Promise((resolve) => { launch = resolve; });
  const manager = createLiveServiceManager({
    env: { PATH: "existing" }, platform: "linux", existsSync: () => true,
    findAvailablePortImpl: () => portReady,
    fetchImpl: async () => ({ ok: spawned > 0, text: async () => "[]" }),
    spawnImpl: (executable, args, options) => {
      spawned += 1;
      assert.match(executable, /native-engine[\\/]target[\\/]release[\\/]transcription-engine$/);
      assert.deepEqual(args,['serve','--port','43210']);
      assert.ok(options.env.PATH.startsWith(require("node:path").join(resolveLiveProjectRoot(), "..", "native-engine", "runtime", "sqlite")));
      const child = new EventEmitter();
      child.kill = () => true;
      return child;
    }
  });
  const first = manager.initialize();
  const second = manager.initialize();
  launch(43210);
  assert.deepEqual(await first, await second);
  assert.equal(spawned, 1);
  manager.shutdown();
});

test("validated Nano install selects CUDA Nano and three capture slots on Windows", async () => {
  let running = false;
  let launchedEnv;
  const manager = createLiveServiceManager({
    env: {}, platform: "win32", existsSync: () => true,
    findAvailablePortImpl: async () => 43123,
    fetchImpl: async (url) => ({ ok: running, text: async () => url.endsWith("/api/asr")
      ? '{"backend":"cohere_nano","max_captures":3}' : "[]" }),
    spawnImpl: (_executable, _args, options) => {
      launchedEnv = options.env;
      running = true;
      const child = new EventEmitter();
      child.kill = () => true;
      return child;
    }
  });
  const state = await manager.initialize();
  assert.equal(launchedEnv.ASR_BACKEND, "cohere_nano");
  assert.equal(launchedEnv.LIVE_MAX_CAPTURES, "3");
  assert.deepEqual(state.asr, { backend: "cohere_nano", max_captures: 3 });
  manager.shutdown();
});

test("shutdown while initialization waits prevents a late backend spawn", async () => {
  let launch;
  const portReady = new Promise((resolve) => { launch = resolve; });
  let spawned = 0;
  const manager = createLiveServiceManager({
    env: {}, existsSync: () => true, findAvailablePortImpl: () => portReady,
    fetchImpl: async () => ({ ok: false, text: async () => "[]" }),
    spawnImpl: () => { spawned += 1; }
  });
  const pending = manager.initialize();
  await new Promise((resolve) => setImmediate(resolve));
  manager.shutdown({ permanent: true });
  launch(43210);
  await assert.rejects(pending, /shutting down/);
  assert.equal(spawned, 0);
});

test("late stop cleanup after shutdown contacts the existing backend without initializing", async () => {
  const calls = [];
  const manager = createLiveServiceManager({ env: {}, fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return { ok: true, text: async () => '{"status":"stopped"}' };
  } });
  manager.shutdown({ permanent: true });
  await assert.rejects(manager.initialize(), /shutting down/);
  await manager.stopRun("abcdef123456");
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.endsWith("/api/runs/abcdef123456/stop"));
});

test("finds an available localhost port when the preferred port is occupied", async (t) => {
  const occupiedServer = net.createServer();
  await new Promise((resolve, reject) => {
    occupiedServer.once("error", reject);
    occupiedServer.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => occupiedServer.close(resolve)));

  const occupiedPort = occupiedServer.address().port;
  const availablePort = await findAvailableLocalPort(occupiedPort);

  assert.notEqual(availablePort, occupiedPort);
  assert.ok(availablePort > 0 && availablePort <= 65535);
});

test("uses an OS-assigned port when binding to the preferred port is denied", async (t) => {
  const attemptedPorts = [];
  const denied = Object.assign(new Error("listen EACCES"), { code: "EACCES" });
  t.mock.method(net, "createServer", () => {
    const server = new EventEmitter();
    server.listen = ({ port }, onListening) => {
      attemptedPorts.push(port);
      if (port === 8765) {
        queueMicrotask(() => server.emit("error", denied));
      } else {
        queueMicrotask(onListening);
      }
    };
    server.address = () => ({ port: 43210 });
    server.close = (onClosed) => queueMicrotask(onClosed);
    return server;
  });

  assert.equal(await findAvailableLocalPort(8765), 43210);
  assert.deepEqual(attemptedPorts, [8765, 0]);
});

test("starts the live engine on a fallback port when the preferred port serves another app", async () => {
  const spawnCalls = [];
  let spawnedChild;
  const manager = createLiveServiceManager({
    env: { PATH: "" },
    existsSync: () => true,
    port: 8765,
    findAvailablePortImpl: async (preferredPort) => preferredPort === 8765 ? 43210 : preferredPort,
    fetchImpl: async (url) => {
      const isFallback = url.startsWith("http://127.0.0.1:43210/");
      return {
        ok: isFallback,
        status: isFallback ? 200 : 401,
        text: async () => isFallback ? "[]" : JSON.stringify({ detail: "Unauthorized" })
      };
    },
    spawnImpl: (executable, args, options) => {
      spawnCalls.push({ executable, args, options });
      spawnedChild = new EventEmitter();
      spawnedChild.stdout = new EventEmitter();
      spawnedChild.stderr = new EventEmitter();
      spawnedChild.kill = () => true;
      return spawnedChild;
    }
  });

  const result = await manager.initialize();

  assert.equal(result.ready, true);
  assert.equal(result.baseUrl, "http://127.0.0.1:43210");
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].args.at(-1), "43210");
  manager.shutdown();
});
