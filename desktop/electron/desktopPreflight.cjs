const fs = require("node:fs");
const path = require("node:path");
const { nativePaths } = require("./nativeRuntime.cjs");

// Inspect fixed install markers only: no model import, user data read or process start.
function desktopPreflight(rootDir, { env = process.env, platform = process.platform, existsSync = fs.existsSync } = {}) {
  const native = nativePaths(rootDir, env, platform);
  const engine = { executable: native.executable, source: env.WHISPER_NATIVE_ENGINE_BINARY ? "explicit" : "project", file_exists: existsSync(native.executable) };
  return {
    schema_version: 2,
    file_engine: engine,
    live_engine: engine,
    desktop_dependencies_present: ["electron", "vite"].every((name) => existsSync(path.join(rootDir, "desktop", "node_modules", name, "package.json"))),
    warnings: [
      "File presence does not verify native libraries, model/device readiness, callback reachability or active transcription.",
      "No service startup/shutdown, install, YouTube request or transcript/secret read occurs."
    ]
  };
}
if (require.main === module) {
  // Windows PowerShell 5.1 can decode native output with a legacy code page.
  // ASCII JSON escapes preserve Unicode paths without changing the caller's console.
  const output = JSON.stringify(desktopPreflight(path.resolve(__dirname, "../..")), null, 2);
  process.stdout.write(output.replace(/[\u007f-\uffff]/g, (ch) => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")) + "\n");
}
module.exports = { desktopPreflight };
