const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { desktopPreflight } = require("./desktopPreflight.cjs");

test("explicit native override serves file and live without modifying environment", () => {
  const env = { WHISPER_NATIVE_ENGINE_BINARY: "D:\\native engine\\transcription-engine.exe", WHISPER_PYTHON: "D:\\old\\python.exe" };
  const before = { ...env };
  const result = desktopPreflight("D:\\product", { env, platform: "win32", existsSync: () => true });
  assert.equal(result.file_engine.executable, env.WHISPER_NATIVE_ENGINE_BINARY);
  assert.equal(result.file_engine.source, "explicit");
  assert.equal(result.live_engine.executable, env.WHISPER_NATIVE_ENGINE_BINARY);
  assert.deepEqual(env, before);
});
test("legacy host Python is not selected by the native launcher", () => {
  const legacy = "C:\\whisper\\torch-env\\Scripts\\python.exe";
  const result = desktopPreflight("D:\\portable", { env: {}, platform: "win32", existsSync: (p) => p === legacy });
  assert.notEqual(result.file_engine.executable, legacy);
  assert.equal(result.file_engine.source, "project");
  assert.equal(result.file_engine.file_exists, false);
  assert.equal(result.desktop_dependencies_present, false);
});
test("clean host reports missing native executable", () => {
  const result = desktopPreflight("/product", { env: {}, platform: "linux", existsSync: () => false });
  assert.match(result.file_engine.executable,/native-engine[\\/]target[\\/]release[\\/]transcription-engine$/);
  assert.equal(result.file_engine.file_exists, false);
  assert.equal(result.live_engine.file_exists, false);
});
test("inspection probes only fixed environment and dependency markers", () => {
  const seen = [];
  const result = desktopPreflight(path.resolve("portable"), { env: {}, platform: "linux", existsSync: (p) => { seen.push(p); return true; } });
  assert.equal(result.desktop_dependencies_present, true);
  assert.ok(seen.every((p) => !/data|knowledge|state|token|key/i.test(p)));
  assert.equal(result.file_engine.source, "project");
});
