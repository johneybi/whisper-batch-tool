const path = require("node:path");

function nativePaths(rootDir, env = process.env, platform = process.platform) {
  const root = path.join(rootDir, "services", "native-engine");
  const runtime = path.join(root, "runtime");
  const executable = String(env.WHISPER_NATIVE_ENGINE_BINARY || "").trim() || path.join(root, "target", "release", platform === "win32" ? "transcription-engine.exe" : "transcription-engine");
  return { root, runtime, executable, data: path.join(rootDir, "services", "live-engine", "data") };
}

function nativeEnvironment(rootDir, env = process.env, platform = process.platform) {
  const paths = nativePaths(rootDir, env, platform);
  let configured = [];
  try {
    const value = JSON.parse(env.NATIVE_ASR_PROFILE_PATHS || "[]");
    if (Array.isArray(value)) configured = value.filter(item => typeof item === "string");
  } catch {}
  return { ...env,
    NATIVE_ENGINE_ROOT: paths.root,
    NATIVE_ENGINE_RUNTIME_DIR: paths.runtime,
    DATA_DIR: paths.data,
    DATABASE_PATH: path.join(paths.data, "app.db"),
    KNOWLEDGE_DIR: path.join(paths.data, "knowledge"),
    MODEL_CACHE_DIR: path.join(paths.data, "models"),
    NATIVE_ASR_PROFILE_PATHS: JSON.stringify([...new Set(configured)].slice(0, 8)),
    PATH: [path.join(paths.runtime, "sqlite"), env.PATH || ""].join(path.delimiter)
  };
}

module.exports = { nativePaths, nativeEnvironment };
