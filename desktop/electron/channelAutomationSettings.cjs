const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const LOAD_ERROR = "Could not load channel automation settings. Preserve the settings file and restore access to secure storage or repair the file before trying again.";
const SAVE_ERROR = "Could not save channel automation settings. Check access to the settings folder and secure storage, then try again.";
const PREPARED_ERROR = "Prepare channel automation settings again before saving.";
const PAYLOAD_ERROR = "Channel automation settings must contain only enabled, public_base_url, api_key, and clear_api_key.";
const URL_ERROR = "WebSub public base URL must be an HTTPS URL of at most 1500 characters without whitespace, credentials, query, fragment, or a localhost address.";
const KEY_ERROR = "YouTube API key must contain at most 512 printable ASCII characters.";
const PAYLOAD_FIELDS = new Set(["enabled", "public_base_url", "api_key", "clear_api_key"]);
const STORAGE_FIELDS = new Set(["version", "enabled", "public_base_url", "key_ciphertext", "token_ciphertext"]);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
let stagingSequence = 0;

function readRecord(value, allowedFields, message) {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new Error();
    const result = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (!allowedFields.has(key)) throw new Error();
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      // Do not invoke a getter that can throw an error containing a secret.
      if (!descriptor || !hasOwn(descriptor, "value")) throw new Error();
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    throw new Error(message);
  }
}

function validatePublicBaseUrl(value) {
  if (typeof value !== "string" || value.length > 1500) throw new Error(URL_ERROR);
  if (value === "") return "";
  // Match WebSubService.validate_public_base_url, including empty ?/# markers.
  if (/[?#\\\s\u0000-\u001f\u007f\u0085]/u.test(value) || !/^https:\/\/[^/]/i.test(value)) {
    throw new Error(URL_ERROR);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(URL_ERROR);
  }
  const authority = value.slice(value.indexOf("://") + 3).split("/")[0];
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (parsed.protocol !== "https:" || !hostname || authority.includes("@")
      || parsed.username || parsed.password || parsed.search || parsed.hash
      || ["localhost", "127.0.0.1", "::1"].includes(hostname)) {
    throw new Error(URL_ERROR);
  }
  return value.replace(/\/+$/, "");
}

function validateApiKey(value) {
  if (typeof value !== "string" || value.length > 512 || /[^\x20-\x7e]/u.test(value)) {
    throw new Error(KEY_ERROR);
  }
  return value.trim();
}

function validManagementToken(value) {
  return typeof value === "string" && value.length >= 32 && !/[^\x20-\x7e]/u.test(value)
    && value === value.trim();
}

function resolveSafeStorage(implementation) {
  if (implementation !== undefined) return implementation;
  // Resolve only when the factory runs, after Electron's whenReady().
  try {
    return require("electron").safeStorage;
  } catch {
    return null;
  }
}

function secureStorageAvailable(implementation) {
  try {
    return Boolean(implementation
      && typeof implementation.encryptString === "function"
      && typeof implementation.decryptString === "function"
      && implementation.isEncryptionAvailable() === true
      && (typeof implementation.getSelectedStorageBackend !== "function"
        || implementation.getSelectedStorageBackend() !== "basic_text"));
  } catch {
    return false;
  }
}

function createChannelAutomationSettings({
  storagePath,
  env = process.env,
  fsImpl = fs,
  safeStorageImpl,
  randomBytesImpl = crypto.randomBytes
} = {}) {
  const safeStorage = resolveSafeStorage(safeStorageImpl);
  const encrypted = secureStorageAvailable(safeStorage);
  const preparedRevisions = new WeakMap();
  let resolvedStoragePath;
  let current;
  let revision = 0;

  function decrypt(value) {
    if (!encrypted || typeof value !== "string" || value === "") throw new Error();
    const ciphertext = Buffer.from(value, "base64");
    if (!ciphertext.length || ciphertext.toString("base64") !== value) throw new Error();
    return safeStorage.decryptString(ciphertext);
  }

  try {
    if (typeof storagePath !== "string" || !storagePath.trim() || storagePath.includes("\0")) {
      throw new Error();
    }
    resolvedStoragePath = path.resolve(storagePath);
    let stored;
    let source;
    try {
      source = fsImpl.readFileSync(resolvedStoragePath, "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (source !== undefined) {
      stored = readRecord(JSON.parse(source), STORAGE_FIELDS, LOAD_ERROR);
      if (stored.version !== 1 || typeof stored.enabled !== "boolean" || !hasOwn(stored, "public_base_url")) {
        throw new Error();
      }
    }
    const runtime = {
      enabled: stored?.enabled ?? false,
      public_base_url: validatePublicBaseUrl(stored ? stored.public_base_url : ""),
      api_key: stored && hasOwn(stored, "key_ciphertext") ? validateApiKey(decrypt(stored.key_ciphertext)) : "",
      management_token: stored && hasOwn(stored, "token_ciphertext") ? decrypt(stored.token_ciphertext) : ""
    };
    // Validate stored secrets before environment overrides; an override must not
    // hide an unreadable file and permit it to be overwritten.
    if (stored && hasOwn(stored, "token_ciphertext") && !validManagementToken(runtime.management_token)) {
      throw new Error();
    }
    if (hasOwn(env, "WHISPER_AUTO_TRANSCRIBE")) {
      if (typeof env.WHISPER_AUTO_TRANSCRIBE !== "string") throw new Error();
      runtime.enabled = ["1", "true"].includes(env.WHISPER_AUTO_TRANSCRIBE.trim().toLowerCase());
    }
    if (hasOwn(env, "WEBSUB_PUBLIC_BASE_URL")) {
      runtime.public_base_url = validatePublicBaseUrl(env.WEBSUB_PUBLIC_BASE_URL);
    }
    if (hasOwn(env, "YOUTUBE_API_KEY")) runtime.api_key = validateApiKey(env.YOUTUBE_API_KEY);
    if (hasOwn(env, "WEBSUB_MANAGEMENT_TOKEN")) {
      if (typeof env.WEBSUB_MANAGEMENT_TOKEN !== "string") throw new Error();
      const token = env.WEBSUB_MANAGEMENT_TOKEN.trim();
      if (validManagementToken(token)) runtime.management_token = token;
    }
    if (!runtime.management_token) {
      const bytes = randomBytesImpl(32);
      if (!Buffer.isBuffer(bytes) || bytes.length !== 32) throw new Error();
      runtime.management_token = bytes.toString("base64url");
    }
    current = Object.freeze(runtime);
  } catch {
    throw new Error(LOAD_ERROR);
  }

  function getPublic() {
    return Object.freeze({
      enabled: current.enabled,
      public_base_url: current.public_base_url,
      api_key_configured: current.api_key !== "",
      secret_persistence: encrypted ? "encrypted" : "session"
    });
  }

  function getRuntime() {
    return Object.freeze({ ...current });
  }

  function prepare(payload) {
    const values = readRecord(payload, PAYLOAD_FIELDS, PAYLOAD_ERROR);
    if (typeof values.enabled !== "boolean") {
      throw new Error("Channel automation enabled must be an explicit boolean.");
    }
    const publicBaseUrl = validatePublicBaseUrl(values.public_base_url);
    if (hasOwn(values, "clear_api_key") && typeof values.clear_api_key !== "boolean") {
      throw new Error("clear_api_key must be an explicit boolean.");
    }
    const newKey = hasOwn(values, "api_key") ? validateApiKey(values.api_key) : "";
    if (values.clear_api_key === true && newKey !== "") {
      throw new Error("Clear the YouTube API key or provide a replacement, but not both.");
    }
    const proposed = Object.freeze({
      enabled: values.enabled,
      public_base_url: publicBaseUrl,
      api_key: values.clear_api_key === true ? "" : newKey || current.api_key,
      management_token: current.management_token
    });
    preparedRevisions.set(proposed, revision);
    return proposed;
  }

  function encrypt(value) {
    const ciphertext = safeStorage.encryptString(value);
    if (!Buffer.isBuffer(ciphertext) || ciphertext.length === 0) throw new Error();
    return ciphertext.toString("base64");
  }

  function save(prepared) {
    if (!prepared || typeof prepared !== "object" || !preparedRevisions.has(prepared)
        || preparedRevisions.get(prepared) !== revision) {
      throw new Error(PREPARED_ERROR);
    }
    let descriptor = null;
    let ownsStagingFile = false;
    // Exclusive creation prevents a collision from truncating someone else's
    // file. Cleanup is restricted to this exact path after creation succeeds.
    const tmpPath = `${resolvedStoragePath}.${process.pid}.${Date.now()}.${++stagingSequence}.tmp`;
    try {
      const stored = {
        version: 1,
        enabled: prepared.enabled,
        public_base_url: prepared.public_base_url
      };
      if (encrypted) {
        if (prepared.api_key) stored.key_ciphertext = encrypt(prepared.api_key);
        stored.token_ciphertext = encrypt(prepared.management_token);
      }
      fsImpl.mkdirSync(path.dirname(resolvedStoragePath), { recursive: true, mode: 0o700 });
      descriptor = fsImpl.openSync(tmpPath, "wx", 0o600);
      ownsStagingFile = true;
      fsImpl.writeFileSync(descriptor, JSON.stringify(stored, null, 2), { encoding: "utf8" });
      fsImpl.closeSync(descriptor);
      descriptor = null;
      fsImpl.renameSync(tmpPath, resolvedStoragePath);
      ownsStagingFile = false;
    } catch {
      throw new Error(SAVE_ERROR);
    } finally {
      if (descriptor !== null) {
        try { fsImpl.closeSync(descriptor); } catch { /* Preserve the fixed persistence error. */ }
      }
      if (ownsStagingFile) {
        try { fsImpl.unlinkSync(tmpPath); } catch { /* Never delete the settings file or another path. */ }
      }
    }
    current = prepared;
    revision += 1;
    return getPublic();
  }

  return { getPublic, getRuntime, prepare, save };
}

module.exports = { createChannelAutomationSettings };
