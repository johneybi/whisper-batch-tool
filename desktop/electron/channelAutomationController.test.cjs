const assert = require("node:assert/strict");
const test = require("node:test");
const { createChannelAutomationController } = require("./channelAutomationController.cjs");

function fixture(overrides = {}) {
  let config = { enabled: false, public_base_url: "", api_key: "private-key", management_token: "private-token" };
  let connection = { enabled: false, public_base_url: "", api_key_configured: true, execution_ready: false };
  const calls = [];
  const settings = {
    getPublic: () => ({ enabled: config.enabled, public_base_url: config.public_base_url,
      api_key_configured: Boolean(config.api_key), secret_persistence: "encrypted" }),
    getRuntime: () => ({ ...config }),
    prepare: (payload) => ({ ...config, ...payload }),
    save: (next) => { config = next; calls.push("save"); }
  };
  const service = {
    getAutomationSettings: async () => connection,
    listChannels: async () => ({ channels: [] }),
    listAutomaticVideos: async () => [],
    configureAutomation: async (next) => { calls.push(next.enabled ? "enable" : "disable");
      connection = { enabled: next.enabled, public_base_url: next.public_base_url,
        api_key_configured: Boolean(next.api_key), execution_ready: next.enabled };
      return connection;
    },
    registerChannel: async () => calls.push("register"),
    disableChannel: async () => calls.push("disable-channel"),
    stopAutomaticVideo: async () => calls.push("stop-video"),
    ...overrides.service
  };
  const automatic = { start: () => calls.push("start-manager"), stop: () => calls.push("stop-manager") };
  const controller = createChannelAutomationController({ getSettings: () => settings,
    liveService: service, automaticTranscription: automatic, ...overrides });
  return { controller, settings, calls, service };
}

test("public automation state never returns API keys or management credentials", async () => {
  const f = fixture();
  const state = await f.controller.getState();
  assert.equal(state.settings.api_key_configured, true);
  assert.doesNotMatch(JSON.stringify(state), /private-key|private-token/);
});

test("settings apply before persistence and enabling starts only the admission manager", async () => {
  const f = fixture();
  await f.controller.saveSettings({ enabled: true, public_base_url: "https://relay.example" });
  assert.deepEqual(f.calls.slice(0, 4), ["stop-manager", "enable", "save", "start-manager"]);
  assert.equal((await f.controller.getState()).settings.enabled, true);
});

test("failed persistence restores the earlier runtime configuration", async () => {
  const f = fixture();
  f.settings.save = () => { throw new Error("storage unavailable"); };
  await assert.rejects(f.controller.saveSettings({ enabled: true, public_base_url: "https://relay.example" }), /storage/);
  assert.ok(f.calls.includes("disable"));
  assert.equal((await f.controller.getState()).connection.enabled, false);
});

test("mutations serialize and snapshots wait for pending configuration", async () => {
  let release;
  let entered = 0;
  const pending = new Promise((resolve) => { release = resolve; });
  const f = fixture({ service: { configureAutomation: async (next) => {
    entered += 1;
    if (entered === 1) await pending;
    return { enabled: next.enabled, execution_ready: next.enabled };
  } } });
  const save = f.controller.saveSettings({ enabled: true });
  const registration = f.controller.registerChannel({ channel_id: "UC" + "a".repeat(22) });
  const snapshot = f.controller.getState();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(entered, 1);
  assert.ok(!f.calls.includes("register"));
  release();
  await Promise.all([save, registration, snapshot]);
  assert.ok(f.calls.indexOf("register") > f.calls.indexOf("save"));
});

test("a rejected mutation does not poison subsequent channel actions", async () => {
  const f = fixture();
  await assert.rejects(f.controller.registerChannel({ channel_id: "id", unexpected: true }));
  await f.controller.disableChannel("channel");
  assert.ok(f.calls.includes("disable-channel"));
});

test("smoke mode and shutdown never start the admission manager", async () => {
  const f = fixture({ isSmoke: () => true });
  await f.controller.saveSettings({ enabled: true });
  assert.ok(!f.calls.includes("start-manager"));
  const closing = fixture({ isClosing: () => true });
  await assert.rejects(closing.controller.saveSettings({ enabled: true }), /종료/);
  assert.deepEqual(closing.calls, []);
});

test("stopping a video and disabling a channel target only the requested entity", async () => {
  const f = fixture();
  await f.controller.stopVideo("video");
  await f.controller.disableChannel("channel");
  assert.equal(f.calls.filter((call) => call === "stop-video").length, 1);
  assert.equal(f.calls.filter((call) => call === "disable-channel").length, 1);
});

test("a mismatched attached backend yields an actionable fixed error", async () => {
  const error = new Error("untrusted-server-text");
  error.statusCode = 401;
  const f = fixture({ service: { getAutomationSettings: async () => { throw error; } } });
  await assert.rejects(f.controller.getState(), /함께 다시 시작/);
});
