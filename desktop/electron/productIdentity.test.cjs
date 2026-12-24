const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PRODUCT_NAME, configureProductStorage } = require("./productIdentity.cjs");

test("SOROK is the display name and the runtime package name is stable", () => {
  const { productName, name } = require("../package.json");
  assert.equal(PRODUCT_NAME, "SOROK");
  assert.equal(productName, PRODUCT_NAME);
  assert.equal(name, "whisper-batch-transcriber-desktop");
});

function createAppFixture(t) {
  const appData = fs.mkdtempSync(path.join(os.tmpdir(), "sorok-product-identity-"));
  t.after(() => fs.rmSync(appData, { recursive: true, force: true }));
  const paths = { appData };
  const app = Object.assign(new EventEmitter(), {
    name: PRODUCT_NAME,
    getPath: (name) => paths[name],
    setPath: (name, value) => { paths[name] = value; },
    setName(name) { this.name = name; }
  });
  return {
    app,
    paths,
    currentProfile: path.join(appData, "Whisper Studio"),
    legacyProfile: path.join(appData, "whisper-batch-transcriber-desktop")
  };
}

test("existing Whisper Studio profile takes precedence for settings and Chromium storage", (t) => {
  const { app, paths, currentProfile, legacyProfile } = createAppFixture(t);
  fs.mkdirSync(currentProfile);
  fs.mkdirSync(legacyProfile);
  const settings = path.join(currentProfile, "channel-automation.json");
  fs.writeFileSync(settings, "{}");

  configureProductStorage(app, "win32");

  assert.equal(paths.userData, currentProfile);
  assert.equal(paths.sessionData, currentProfile);
  assert.equal(app.name, PRODUCT_NAME);
  assert.equal(fs.readFileSync(settings, "utf8"), "{}");
});

test("an older profile is reused in place when it is the only existing profile", (t) => {
  const { app, paths, currentProfile, legacyProfile } = createAppFixture(t);
  fs.mkdirSync(legacyProfile);

  configureProductStorage(app, "darwin");

  assert.equal(paths.userData, legacyProfile);
  assert.equal(paths.sessionData, legacyProfile);
  assert.equal(app.name, "whisper-batch-transcriber-desktop");
  assert.equal(fs.existsSync(currentProfile), false);
  app.emit("will-finish-launching");
  assert.equal(app.name, PRODUCT_NAME);
});

test("first launch creates the stable profile and restores the display name before menu creation", (t) => {
  const { app, paths, currentProfile } = createAppFixture(t);
  app.once("will-finish-launching", () => assert.equal(app.name, PRODUCT_NAME));

  configureProductStorage(app, "linux");

  assert.equal(paths.userData, currentProfile);
  assert.equal(paths.sessionData, currentProfile);
  assert.ok(fs.statSync(currentProfile).isDirectory());
  assert.equal(app.name, "Whisper Studio");
  app.emit("will-finish-launching");
  assert.equal(app.name, PRODUCT_NAME);
});
