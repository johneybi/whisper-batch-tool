import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { appendFile, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTranscriptServer, loadAccessKey } from "./server.js";
import { LiveEngineClient } from "./transcripts.js";

const directory = path.dirname(fileURLToPath(import.meta.url));
const stateDir = path.resolve(process.env.WHISPER_MCP_STATE_DIR || path.join(directory, ".state"));
const executableName = process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
const bundled = path.join(stateDir, "bin", executableName);
const cloudflared = process.env.WHISPER_CLOUDFLARED || (existsSync(bundled) ? bundled : executableName);
const port = Number(process.env.WHISPER_MCP_PORT || 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid WHISPER_MCP_PORT.");

let bridge;
let tunnel;
let tunnelMonitor;
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(tunnelMonitor);
  tunnel?.kill();
  await bridge?.close();
  await writeFile(path.join(stateDir, "stopped"), new Date().toISOString(), { mode: 0o600 }).catch(() => {});
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { void stop(); });

try {
  const accessKey = await loadAccessKey(stateDir, process.env.WHISPER_MCP_ACCESS_KEY);
  const engine = new LiveEngineClient({ baseUrl: process.env.WHISPER_LIVE_URL,
    runIds: (process.env.WHISPER_MCP_RUN_IDS || "").split(",").map((id) => id.trim()).filter(Boolean) });
  bridge = await createTranscriptServer({ engine, stateDir, accessKey,
    onError: (message) => console.error(message) });
  await bridge.listen(port);
  let publicOrigin;
  let tunnelPid;
  if (process.argv.includes("--reuse-tunnel")) {
    // run.ps1 verifies the recorded process command line before selecting this mode.
    // Keep the existing tunnel alive so both web connectors retain their URL.
    const saved = JSON.parse(await readFile(path.join(stateDir, "connection.json"), "utf8"));
    if (saved.local_port !== port || !Number.isSafeInteger(saved.tunnel_pid) || saved.tunnel_pid <= 0
      || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(saved.public_origin)
      || saved.url !== `${saved.public_origin}${bridge.endpointPath}`) {
      throw new Error("Saved HTTPS tunnel does not match this server.");
    }
    process.kill(saved.tunnel_pid, 0);
    publicOrigin = saved.public_origin;
    tunnelPid = saved.tunnel_pid;
    tunnelMonitor = setInterval(() => {
      try { process.kill(tunnelPid, 0); }
      catch { console.error("The HTTPS tunnel stopped."); void stop(); process.exitCode = 1; }
    }, 5000);
    tunnelMonitor.unref();
  } else {
    tunnel = spawn(cloudflared, ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${port}`,
      "--http-host-header", "127.0.0.1", "--protocol", "http2"], {
      detached: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    publicOrigin = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("The HTTPS tunnel did not provide an address within 45 seconds.")), 45000);
      const clean = () => clearTimeout(timeout);
      let buffer = "";
      const receive = (chunk) => {
        void appendFile(path.join(stateDir, "tunnel.log"), chunk).catch(() => {});
        buffer = (buffer + chunk.toString("utf8")).slice(-16384);
        const match = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/.exec(buffer);
        if (match) { clean(); resolve(match[0]); }
      };
      tunnel.stdout.on("data", receive); tunnel.stderr.on("data", receive);
      tunnel.once("error", () => { clean(); reject(new Error("cloudflared could not start. Install it or set WHISPER_CLOUDFLARED.")); });
      tunnel.once("exit", () => { clean(); reject(new Error("The HTTPS tunnel exited before it was ready.")); });
    });
    tunnelPid = tunnel.pid;
    tunnel.once("exit", () => { if (!stopping) { console.error("The HTTPS tunnel stopped."); void stop(); process.exitCode = 1; } });
  }
  const connection = { url: `${publicOrigin}${bridge.endpointPath}`,
    public_origin: publicOrigin, pid: process.pid, tunnel_pid: tunnelPid,
    local_port: port, created_at: new Date().toISOString() };
  const temporaryConnection = path.join(stateDir, `connection-${process.pid}.tmp`);
  await writeFile(temporaryConnection, JSON.stringify(connection, null, 2), { mode: 0o600 });
  await rename(temporaryConnection, path.join(stateDir, "connection.json"));
  console.log(`Connector URL: ${connection.url}`);
  console.log("Authentication: None (the random URL path is the access credential). Keep the entire URL private.");
  console.log("Open Whisper Studio's live workspace. Use run.ps1 -Stop to stop the MCP and tunnel.");
} catch (error) {
  console.error(error.message);
  await stop(); process.exitCode = 1;
}
