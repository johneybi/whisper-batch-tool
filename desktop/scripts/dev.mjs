import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "vite";

const require = createRequire(import.meta.url);
const electron = require("electron");
let server;
let child;
let stopping = false;

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  if (child && child.exitCode === null && child.signalCode === null) child.kill();
  if (server) await server.close();
  process.exitCode = code;
}

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

try {
  // Vite treats port 0 as its default, so try successive ports while binding.
  for (let port = 5173; port < 5273; port++) {
    server = await createServer({ server: { host: "127.0.0.1", port, strictPort: false } });
    try {
      await server.listen();
      break;
    } catch (error) {
      await server.close();
      server = undefined;
      if (!["EADDRINUSE", "EACCES"].includes(error.code) || port === 5272) throw error;
      console.log(`Port ${port} is unavailable; trying ${port + 1}.`);
    }
  }
  const address = server.httpServer.address();
  if (!address || typeof address === "string") throw new Error("Vite did not provide a TCP address");
  const url = `http://127.0.0.1:${address.port}`;
  console.log(`Vite development server: ${url}`);
  child = spawn(electron, ["."], {
    stdio: "inherit",
    env: { ...process.env, VITE_DEV_SERVER_URL: url },
  });
  child.on("error", (error) => {
    console.error("Could not start Electron:", error);
    void stop(1);
  });
  child.on("exit", (code, signal) => void stop(code ?? (signal ? 1 : 0)));
} catch (error) {
  console.error("Could not start the development app:", error);
  await stop(1);
}
