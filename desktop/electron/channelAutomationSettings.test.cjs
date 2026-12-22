const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createChannelAutomationSettings } = require("./channelAutomationSettings.cjs");

const API_KEY = "test-youtube-api-key";
const REPLACEMENT_KEY = "replacement-youtube-api-key";
const TOKEN = "test-management-token-0123456789abcdef";
const BASE_URL = "https://relay.example/prefix";
const LOAD_ERROR = "Could not load channel automation settings. Preserve the settings file and restore access to secure storage or repair the file before trying again.";
const SAVE_ERROR = "Could not save channel automation settings. Check access to the settings folder and secure storage, then try again.";

function makeSafeStorage(overrides = {}) {
  const encryptionKey = Buffer.alloc(32, 73);
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString(value) {
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey, nonce);
      const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
    },
    decryptString(ciphertext) {
      const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey, ciphertext.subarray(0, 12));
      decipher.setAuthTag(ciphertext.subarray(12, 28));
      return Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]).toString("utf8");
    },
    ...overrides
  };
}

function fixture(t, overrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-channel-settings-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return {
    directory,
    storagePath: path.join(directory, "automation.json"),
    env: {},
    safeStorageImpl: makeSafeStorage(),
    randomBytesImpl: () => Buffer.alloc(32, 11),
    ...overrides
  };
}

function seed(options) {
  const settings = createChannelAutomationSettings(options);
  settings.save(settings.prepare({ enabled: true, public_base_url: BASE_URL, api_key: API_KEY }));
  return settings;
}

function assertRedactedError(action, expected) {
  assert.throws(action, (error) => {
    assert.ok(error instanceof Error);
    if (expected) assert.equal(error.message, expected);
    assert.equal(error.cause, undefined);
    for (const secret of [API_KEY, REPLACEMENT_KEY, TOKEN]) {
      assert.equal(String(error.stack).includes(secret), false);
      assert.equal(JSON.stringify(error).includes(secret), false);
    }
    return true;
  });
}

test("fresh settings generate a 32-byte token and perform no initial persistence", (t) => {
  const options = fixture(t);
  const requests = [];
  const settings = createChannelAutomationSettings({
    ...options,
    randomBytesImpl: (size) => {
      requests.push(size);
      return Buffer.alloc(size, 11);
    },
    fsImpl: {
      ...fs,
      mkdirSync: () => assert.fail("factory must not create a directory"),
      openSync: () => assert.fail("factory must not create a file"),
      writeFileSync: () => assert.fail("factory must not write a file")
    }
  });
  assert.deepEqual(requests, [32]);
  assert.deepEqual(settings.getRuntime(), {
    enabled: false,
    public_base_url: "",
    api_key: "",
    management_token: Buffer.alloc(32, 11).toString("base64url")
  });
  assert.match(settings.getRuntime().management_token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(settings.getPublic(), {
    enabled: false,
    public_base_url: "",
    api_key_configured: false,
    secret_persistence: "encrypted"
  });
  assert.deepEqual(fs.readdirSync(options.directory), []);
});

test("encrypted settings reopen with the same secrets and no random token replacement", (t) => {
  const options = fixture(t);
  const settings = seed(options);
  const savedText = fs.readFileSync(options.storagePath, "utf8");
  const saved = JSON.parse(savedText);
  assert.deepEqual(Object.keys(saved).sort(), ["enabled", "key_ciphertext", "public_base_url", "token_ciphertext", "version"]);
  assert.equal(saved.version, 1);
  assert.equal(saved.api_key, undefined);
  assert.equal(saved.management_token, undefined);
  assert.equal(savedText.includes(API_KEY), false);
  assert.equal(savedText.includes(settings.getRuntime().management_token), false);
  assert.equal(options.safeStorageImpl.decryptString(Buffer.from(saved.key_ciphertext, "base64")), API_KEY);
  const reopened = createChannelAutomationSettings({
    ...options,
    randomBytesImpl: () => assert.fail("stored token must remain stable")
  });
  assert.deepEqual(reopened.getRuntime(), settings.getRuntime());
  assert.deepEqual(reopened.getPublic(), settings.getPublic());
  assert.equal(fs.readFileSync(options.storagePath, "utf8"), savedText);
});

test("environment overrides startup values without writing and take effect on explicit save", (t) => {
  const options = fixture(t);
  seed(options);
  const savedText = fs.readFileSync(options.storagePath, "utf8");
  const settings = createChannelAutomationSettings({
    ...options,
    env: {
      WHISPER_AUTO_TRANSCRIBE: "false",
      WEBSUB_PUBLIC_BASE_URL: "https://other-relay.example/new///",
      YOUTUBE_API_KEY: ` ${REPLACEMENT_KEY} `,
      WEBSUB_MANAGEMENT_TOKEN: ` ${TOKEN} `
    },
    randomBytesImpl: () => assert.fail("environment token must be used")
  });
  assert.deepEqual(settings.getRuntime(), {
    enabled: false,
    public_base_url: "https://other-relay.example/new",
    api_key: REPLACEMENT_KEY,
    management_token: TOKEN
  });
  assert.equal(fs.readFileSync(options.storagePath, "utf8"), savedText);
  settings.save(settings.prepare({ enabled: true, public_base_url: BASE_URL }));
  const reopened = createChannelAutomationSettings(options);
  assert.equal(reopened.getRuntime().api_key, REPLACEMENT_KEY);
  assert.equal(reopened.getRuntime().management_token, TOKEN);
});

test("environment flags and empty values override stored values while short tokens preserve a saved token", (t) => {
  const options = fixture(t);
  const previous = seed(options);
  const settings = createChannelAutomationSettings({
    ...options,
    env: {
      WHISPER_AUTO_TRANSCRIBE: "TRUE",
      WEBSUB_PUBLIC_BASE_URL: "",
      YOUTUBE_API_KEY: "",
      WEBSUB_MANAGEMENT_TOKEN: "too-short"
    }
  });
  assert.equal(settings.getRuntime().enabled, true);
  assert.equal(settings.getRuntime().public_base_url, "");
  assert.equal(settings.getRuntime().api_key, "");
  assert.equal(settings.getRuntime().management_token, previous.getRuntime().management_token);
  for (const value of ["", "0", "false", "yes"]) {
    assert.equal(createChannelAutomationSettings({ ...options, env: { WHISPER_AUTO_TRANSCRIBE: value } }).getRuntime().enabled, false);
  }
  for (const value of ["1", "true"]) {
    assert.equal(createChannelAutomationSettings({ ...options, env: { WHISPER_AUTO_TRANSCRIBE: value } }).getRuntime().enabled, true);
  }
});

test("a missing or short environment token generates a token only once per session", (t) => {
  const options = fixture(t, { safeStorageImpl: null });
  let requests = 0;
  const settings = createChannelAutomationSettings({
    ...options,
    env: { WEBSUB_MANAGEMENT_TOKEN: "too-short" },
    randomBytesImpl: (size) => {
      requests += 1;
      assert.equal(size, 32);
      return Buffer.alloc(size, 22);
    }
  });
  const token = settings.getRuntime().management_token;
  settings.prepare({ enabled: true, public_base_url: "" });
  settings.save(settings.prepare({ enabled: false, public_base_url: BASE_URL }));
  assert.equal(settings.getRuntime().management_token, token);
  assert.equal(requests, 1);
});

test("unavailable and basic_text storage preserve only public settings on disk", (t) => {
  const implementations = [
    null,
    {},
    makeSafeStorage({ isEncryptionAvailable: () => false }),
    makeSafeStorage({ isEncryptionAvailable: () => { throw new Error(API_KEY); } }),
    makeSafeStorage({ getSelectedStorageBackend: () => "basic_text", encryptString: () => assert.fail("basic_text must not encrypt") }),
    makeSafeStorage({ getSelectedStorageBackend: () => { throw new Error(TOKEN); } })
  ];
  for (const safeStorageImpl of implementations) {
    const options = fixture(t, { safeStorageImpl, env: { YOUTUBE_API_KEY: API_KEY, WEBSUB_MANAGEMENT_TOKEN: TOKEN } });
    const settings = createChannelAutomationSettings(options);
    assert.equal(settings.getPublic().secret_persistence, "session");
    settings.save(settings.prepare({ enabled: true, public_base_url: BASE_URL }));
    assert.deepEqual(JSON.parse(fs.readFileSync(options.storagePath, "utf8")), {
      version: 1, enabled: true, public_base_url: BASE_URL
    });
    assert.equal(settings.getRuntime().api_key, API_KEY);
    assert.equal(settings.getRuntime().management_token, TOKEN);
    const reopened = createChannelAutomationSettings({ ...options, env: {}, randomBytesImpl: () => Buffer.alloc(32, 33) });
    assert.equal(reopened.getRuntime().enabled, true);
    assert.equal(reopened.getRuntime().public_base_url, BASE_URL);
    assert.equal(reopened.getRuntime().api_key, "");
    assert.notEqual(reopened.getRuntime().management_token, TOKEN);
  }
});

test("secure storage without a backend selector still encrypts", (t) => {
  const options = fixture(t);
  delete options.safeStorageImpl.getSelectedStorageBackend;
  const settings = seed(options);
  assert.equal(settings.getPublic().secret_persistence, "encrypted");
  assert.equal(createChannelAutomationSettings(options).getRuntime().api_key, API_KEY);
});

test("public getters and save results expose only redacted settings", (t) => {
  const options = fixture(t, { env: { YOUTUBE_API_KEY: API_KEY, WEBSUB_MANAGEMENT_TOKEN: TOKEN } });
  const settings = createChannelAutomationSettings(options);
  const publicResult = settings.save(settings.prepare({ enabled: true, public_base_url: BASE_URL }));
  for (const value of [settings.getPublic(), publicResult]) {
    assert.deepEqual(Object.keys(value).sort(), ["api_key_configured", "enabled", "public_base_url", "secret_persistence"]);
    assert.equal(value.api_key_configured, true);
    assert.equal(JSON.stringify(value).includes(API_KEY), false);
    assert.equal(JSON.stringify(value).includes(TOKEN), false);
    assert.equal(Object.isFrozen(value), true);
  }
  const runtime = settings.getRuntime();
  assert.equal(Reflect.set(runtime, "api_key", "changed"), false);
  assert.equal(settings.getRuntime().api_key, API_KEY);
});

test("prepare returns a complete immutable proposal without changing current settings or disk", (t) => {
  const options = fixture(t);
  const settings = seed(options);
  const previous = settings.getRuntime();
  const savedText = fs.readFileSync(options.storagePath, "utf8");
  const prepared = settings.prepare({ enabled: false, public_base_url: "https://relay.example/other///", api_key: REPLACEMENT_KEY });
  assert.deepEqual(prepared, {
    enabled: false, public_base_url: "https://relay.example/other", api_key: REPLACEMENT_KEY,
    management_token: previous.management_token
  });
  assert.equal(Object.isFrozen(prepared), true);
  assert.equal(Reflect.set(prepared, "management_token", TOKEN), false);
  assert.deepEqual(settings.getRuntime(), previous);
  assert.equal(fs.readFileSync(options.storagePath, "utf8"), savedText);
});

test("omitted and blank keys preserve a key while explicit clearing survives reopening", (t) => {
  const options = fixture(t);
  const settings = seed(options);
  for (const update of [{}, { api_key: "" }, { api_key: "   " }, { clear_api_key: false }, { api_key: "", clear_api_key: false }]) {
    assert.equal(settings.prepare({ enabled: true, public_base_url: "", ...update }).api_key, API_KEY);
  }
  const token = settings.getRuntime().management_token;
  const result = settings.save(settings.prepare({ enabled: false, public_base_url: "", api_key: " ", clear_api_key: true }));
  assert.equal(result.api_key_configured, false);
  assert.equal(settings.getRuntime().api_key, "");
  const saved = JSON.parse(fs.readFileSync(options.storagePath, "utf8"));
  assert.equal(saved.key_ciphertext, undefined);
  assert.equal(typeof saved.token_ciphertext, "string");
  const reopened = createChannelAutomationSettings(options);
  assert.equal(reopened.getRuntime().api_key, "");
  assert.equal(reopened.getRuntime().management_token, token);
});

test("prepare requires explicit booleans and rejects fields outside its own allowlist", (t) => {
  const settings = createChannelAutomationSettings(fixture(t));
  const invalid = [
    null, [], "settings", 1, new Date(), () => undefined,
    {}, { public_base_url: "" }, { enabled: true },
    { enabled: "true", public_base_url: "" }, { enabled: 1, public_base_url: "" },
    { enabled: undefined, public_base_url: "" },
    { enabled: true, public_base_url: "", clear_api_key: "true" },
    { enabled: true, public_base_url: "", clear_api_key: 1 },
    { enabled: true, public_base_url: "", clear_api_key: undefined },
    { enabled: true, public_base_url: "", management_token: TOKEN },
    { enabled: true, public_base_url: "", secret_persistence: "session" },
    { enabled: true, public_base_url: "", extra: API_KEY },
    { enabled: true, public_base_url: "", [Symbol("extra")]: TOKEN },
    Object.assign(Object.create({ enabled: true }), { public_base_url: "" }),
    JSON.parse('{"enabled":true,"public_base_url":"","__proto__":{}}')
  ];
  for (const payload of invalid) assertRedactedError(() => settings.prepare(payload));
  const plain = Object.assign(Object.create(null), { enabled: true, public_base_url: "" });
  assert.equal(settings.prepare(plain).enabled, true);
});

test("payload accessors and proxy failures cannot leak secrets through errors", (t) => {
  const settings = createChannelAutomationSettings(fixture(t));
  let accessed = false;
  const getterPayload = {
    enabled: true, public_base_url: "",
    get api_key() { accessed = true; throw new Error(API_KEY); }
  };
  assertRedactedError(() => settings.prepare(getterPayload));
  assert.equal(accessed, false);
  assertRedactedError(() => settings.prepare(new Proxy({}, { ownKeys: () => { throw new Error(TOKEN); } })));
});

test("callback URL validation matches backend HTTPS rules and its 1500-character bound", (t) => {
  const settings = createChannelAutomationSettings(fixture(t));
  const prefix = "https://relay.example/";
  const maximum = prefix + "a".repeat(1500 - prefix.length);
  for (const [value, expected] of [
    ["", ""], [BASE_URL + "///", BASE_URL], [maximum, maximum],
    ["https://192.168.1.10/prefix", "https://192.168.1.10/prefix"]
  ]) {
    assert.equal(settings.prepare({ enabled: true, public_base_url: value }).public_base_url, expected);
  }
  const invalid = [
    null, undefined, 1, {}, maximum + "a", "http://relay.example", "ftp://relay.example",
    "https://localhost", "https://127.0.0.1", "https://[::1]", "https://LOCALHOST/prefix",
    "https://user:password@relay.example", "https://@relay.example",
    "https://relay.example?", "https://relay.example/#", "https://relay.example?query=value",
    "https://relay.example/#fragment", "https://relay.example/\n", "https://relay.example/\t",
    " https://relay.example", "https://relay.example/has space", "https://relay.example/\u0000",
    "https://relay.example/\u007f", "https://relay.example/\u0085", "https://relay.example\\wrong",
    "https://relay.example:invalid", "https://relay.example:65536", "https:///relay.example", "https://"
  ];
  for (const public_base_url of invalid) assertRedactedError(() => settings.prepare({ enabled: true, public_base_url }));
});

test("API keys are bounded printable ASCII and cannot be replaced and cleared together", (t) => {
  const settings = createChannelAutomationSettings(fixture(t));
  for (const api_key of [null, undefined, 1, {}, "a".repeat(513), " ".repeat(513), "key\n", "key\t", "key\0", "key\x7f", "키"]) {
    assertRedactedError(() => settings.prepare({ enabled: true, public_base_url: "", api_key }));
  }
  assert.equal(settings.prepare({ enabled: true, public_base_url: "", api_key: "a".repeat(512) }).api_key.length, 512);
  assert.equal(settings.prepare({ enabled: true, public_base_url: "", api_key: " key " }).api_key, "key");
  assertRedactedError(() => settings.prepare({ enabled: true, public_base_url: "", api_key: API_KEY, clear_api_key: true }));
});

test("corrupt and plaintext storage fails with a fixed error without modifying the file", (t) => {
  const options = fixture(t);
  const documents = [
    "not-json " + API_KEY, "", "null", "[]", "{}",
    { version: 2, enabled: false, public_base_url: "" },
    { version: 1, enabled: "false", public_base_url: "" },
    { version: 1, enabled: false },
    { version: 1, enabled: false, public_base_url: null },
    { version: 1, enabled: false, public_base_url: "http://relay.example" },
    { version: 1, enabled: false, public_base_url: "", api_key: API_KEY },
    { version: 1, enabled: false, public_base_url: "", management_token: TOKEN },
    { version: 1, enabled: false, public_base_url: "", unexpected: API_KEY },
    { version: 1, enabled: false, public_base_url: "", key_ciphertext: null },
    { version: 1, enabled: false, public_base_url: "", key_ciphertext: "" },
    { version: 1, enabled: false, public_base_url: "", key_ciphertext: "not!base64" },
    { version: 1, enabled: false, public_base_url: "", token_ciphertext: TOKEN }
  ];
  for (const document of documents) {
    const source = typeof document === "string" ? document : JSON.stringify(document);
    fs.writeFileSync(options.storagePath, source);
    assertRedactedError(() => createChannelAutomationSettings({ ...options, env: { YOUTUBE_API_KEY: REPLACEMENT_KEY, WEBSUB_MANAGEMENT_TOKEN: TOKEN } }), LOAD_ERROR);
    assert.equal(fs.readFileSync(options.storagePath, "utf8"), source);
  }
});

test("encrypted secrets cannot be silently replaced when secure storage is unavailable", (t) => {
  const options = fixture(t);
  seed(options);
  const source = fs.readFileSync(options.storagePath, "utf8");
  for (const safeStorageImpl of [null, makeSafeStorage({ isEncryptionAvailable: () => false }), makeSafeStorage({ getSelectedStorageBackend: () => "basic_text" })]) {
    assertRedactedError(() => createChannelAutomationSettings({
      ...options, safeStorageImpl, env: { YOUTUBE_API_KEY: REPLACEMENT_KEY, WEBSUB_MANAGEMENT_TOKEN: TOKEN }
    }), LOAD_ERROR);
    assert.equal(fs.readFileSync(options.storagePath, "utf8"), source);
  }
});

test("decryption errors and invalid decrypted values are redacted even with environment overrides", (t) => {
  const options = fixture(t);
  seed(options);
  const source = fs.readFileSync(options.storagePath, "utf8");
  for (const decryptString of [
    () => { throw new Error(API_KEY + TOKEN); },
    () => null,
    () => "bad\nkey",
    () => "short-token"
  ]) {
    assertRedactedError(() => createChannelAutomationSettings({
      ...options, safeStorageImpl: makeSafeStorage({ decryptString }),
      env: { YOUTUBE_API_KEY: REPLACEMENT_KEY, WEBSUB_MANAGEMENT_TOKEN: TOKEN }
    }), LOAD_ERROR);
    assert.equal(fs.readFileSync(options.storagePath, "utf8"), source);
  }
});

test("read failures, invalid startup values, and token generation failures use the fixed load error", (t) => {
  const options = fixture(t);
  assertRedactedError(() => createChannelAutomationSettings({ ...options, storagePath: "" }), LOAD_ERROR);
  assertRedactedError(() => createChannelAutomationSettings({
    ...options, fsImpl: { ...fs, readFileSync: () => { throw Object.assign(new Error(API_KEY + TOKEN), { code: "EACCES" }); } }
  }), LOAD_ERROR);
  for (const env of [{ WEBSUB_PUBLIC_BASE_URL: API_KEY }, { YOUTUBE_API_KEY: "bad\nkey" }, { WEBSUB_MANAGEMENT_TOKEN: 123 }, { WHISPER_AUTO_TRANSCRIBE: true }]) {
    assertRedactedError(() => createChannelAutomationSettings({ ...options, env }), LOAD_ERROR);
  }
  for (const randomBytesImpl of [() => { throw new Error(API_KEY); }, () => Buffer.alloc(31), () => "not-bytes"]) {
    assertRedactedError(() => createChannelAutomationSettings({ ...options, randomBytesImpl }), LOAD_ERROR);
  }
});

test("save accepts only current proposals from this factory and rejects stale proposals", (t) => {
  const options = fixture(t);
  const settings = createChannelAutomationSettings(options);
  const prepared = settings.prepare({ enabled: true, public_base_url: BASE_URL });
  const stale = settings.prepare({ enabled: false, public_base_url: "" });
  const other = createChannelAutomationSettings(options);
  for (const invalid of [null, {}, settings.getRuntime(), { ...prepared }, other.prepare({ enabled: false, public_base_url: "" })]) {
    assertRedactedError(() => settings.save(invalid));
  }
  assert.equal(fs.existsSync(options.storagePath), false);
  settings.save(prepared);
  const saved = fs.readFileSync(options.storagePath, "utf8");
  assertRedactedError(() => settings.save(prepared));
  assertRedactedError(() => settings.save(stale));
  assert.equal(fs.readFileSync(options.storagePath, "utf8"), saved);
});

test("atomic rename failure preserves current settings, cleans only its staging file, and permits retry", (t) => {
  const options = fixture(t);
  seed(options);
  const previousText = fs.readFileSync(options.storagePath, "utf8");
  const unrelatedPath = path.join(options.directory, "unrelated.tmp");
  fs.writeFileSync(unrelatedPath, "preserve");
  let failRename = true;
  const stagingPaths = [];
  const cleanedPaths = [];
  const modes = [];
  const settings = createChannelAutomationSettings({
    ...options,
    fsImpl: {
      ...fs,
      openSync(filePath, flags, mode) {
        assert.equal(flags, "wx");
        modes.push(mode);
        stagingPaths.push(filePath);
        return fs.openSync(filePath, flags, mode);
      },
      renameSync(source, destination) {
        assert.equal(destination, options.storagePath);
        assert.equal(source, stagingPaths.at(-1));
        if (failRename) throw new Error(API_KEY + TOKEN);
        fs.renameSync(source, destination);
      },
      unlinkSync(filePath) { cleanedPaths.push(filePath); fs.unlinkSync(filePath); }
    }
  });
  const previousRuntime = settings.getRuntime();
  const prepared = settings.prepare({ enabled: false, public_base_url: "", api_key: REPLACEMENT_KEY });
  assertRedactedError(() => settings.save(prepared), SAVE_ERROR);
  assert.deepEqual(settings.getRuntime(), previousRuntime);
  assert.equal(fs.readFileSync(options.storagePath, "utf8"), previousText);
  assert.deepEqual(cleanedPaths, [stagingPaths[0]]);
  assert.deepEqual(fs.readdirSync(options.directory).sort(), ["automation.json", "unrelated.tmp"]);
  assert.equal(fs.readFileSync(unrelatedPath, "utf8"), "preserve");
  failRename = false;
  settings.save(prepared);
  assert.deepEqual(settings.getRuntime(), prepared);
  assert.deepEqual(modes, [0o600, 0o600]);
  if (process.platform !== "win32") assert.equal(fs.statSync(options.storagePath).mode & 0o777, 0o600);
  assert.equal(createChannelAutomationSettings(options).getRuntime().api_key, REPLACEMENT_KEY);
});

test("partial staging writes close the descriptor and leave the old file and runtime intact", (t) => {
  const options = fixture(t);
  seed(options);
  const source = fs.readFileSync(options.storagePath, "utf8");
  let openedDescriptor;
  let stagedPath;
  const settings = createChannelAutomationSettings({
    ...options,
    fsImpl: {
      ...fs,
      openSync(filePath, flags, mode) {
        stagedPath = filePath;
        openedDescriptor = fs.openSync(filePath, flags, mode);
        return openedDescriptor;
      },
      writeFileSync(descriptor, contents) {
        fs.writeFileSync(descriptor, contents.slice(0, 15));
        throw new Error(REPLACEMENT_KEY + TOKEN);
      }
    }
  });
  const previous = settings.getRuntime();
  assertRedactedError(() => settings.save(settings.prepare({ enabled: false, public_base_url: "", api_key: REPLACEMENT_KEY })), SAVE_ERROR);
  assert.deepEqual(settings.getRuntime(), previous);
  assert.equal(fs.readFileSync(options.storagePath, "utf8"), source);
  assert.equal(fs.existsSync(stagedPath), false);
  assert.throws(() => fs.fstatSync(openedDescriptor), { code: "EBADF" });
});

test("exclusive staging collisions never delete a file this save did not create", (t) => {
  const options = fixture(t);
  let collisionPath;
  const settings = createChannelAutomationSettings({
    ...options,
    fsImpl: {
      ...fs,
      openSync(filePath) {
        collisionPath = filePath;
        fs.writeFileSync(filePath, "other-writer");
        throw Object.assign(new Error(API_KEY), { code: "EEXIST" });
      },
      unlinkSync: () => assert.fail("must not remove an unowned staging file")
    }
  });
  const previous = settings.getRuntime();
  assertRedactedError(() => settings.save(settings.prepare({ enabled: true, public_base_url: BASE_URL })), SAVE_ERROR);
  assert.deepEqual(settings.getRuntime(), previous);
  assert.equal(fs.existsSync(options.storagePath), false);
  assert.equal(fs.readFileSync(collisionPath, "utf8"), "other-writer");
});

test("encryption failures never fall back to discarding secrets on disk", (t) => {
  const options = fixture(t);
  seed(options);
  const source = fs.readFileSync(options.storagePath, "utf8");
  for (const encryptString of [() => { throw new Error(API_KEY + TOKEN); }, () => Buffer.alloc(0), () => API_KEY]) {
    const settings = createChannelAutomationSettings({ ...options, safeStorageImpl: makeSafeStorage({ encryptString }) });
    const previous = settings.getRuntime();
    assertRedactedError(() => settings.save(settings.prepare({ enabled: false, public_base_url: "", api_key: REPLACEMENT_KEY })), SAVE_ERROR);
    assert.deepEqual(settings.getRuntime(), previous);
    assert.equal(fs.readFileSync(options.storagePath, "utf8"), source);
    assert.deepEqual(fs.readdirSync(options.directory), ["automation.json"]);
  }
});

test("cleanup failures do not replace the fixed persistence error or mutate current settings", (t) => {
  const options = fixture(t, { safeStorageImpl: null, env: { YOUTUBE_API_KEY: API_KEY, WEBSUB_MANAGEMENT_TOKEN: TOKEN } });
  let cleanupPath;
  const settings = createChannelAutomationSettings({
    ...options,
    fsImpl: {
      ...fs,
      renameSync: () => { throw new Error(API_KEY); },
      unlinkSync(filePath) { cleanupPath = filePath; throw new Error(TOKEN); }
    }
  });
  const previous = settings.getRuntime();
  assertRedactedError(() => settings.save(settings.prepare({ enabled: true, public_base_url: BASE_URL })), SAVE_ERROR);
  assert.deepEqual(settings.getRuntime(), previous);
  assert.equal(fs.existsSync(options.storagePath), false);
  assert.equal(path.dirname(cleanupPath), options.directory);
  const staged = fs.readFileSync(cleanupPath, "utf8");
  assert.equal(staged.includes(API_KEY), false);
  assert.equal(staged.includes(TOKEN), false);
});
