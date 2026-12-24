const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const MAX_BODY_BYTES = 4 * 1024 * 1024;

class BridgeError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function sendJson(response, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(body);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let byteLength = 0;
    let settled = false;

    request.on("data", (chunk) => {
      if (settled) return;
      byteLength += chunk.length;
      if (byteLength > MAX_BODY_BYTES) {
        settled = true;
        reject(new BridgeError(413, "Request body is too large."));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });

    request.on("end", () => {
      if (settled) return;
      settled = true;
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new BridgeError(400, "Request body must be valid JSON."));
      }
    });

    request.on("error", (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
  });
}

function isLoopbackAddress(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function createAgentBridge({ stateDir, handlers }) {
  const token = crypto.randomBytes(32).toString("hex");
  const metadataPath = path.join(stateDir, `bridge-${process.pid}.json`);
  let server = null;

  function authorized(request) {
    const match = /^Bearer\s+([a-f0-9]{64})$/i.exec(request.headers.authorization || "");
    if (!match) return false;
    const supplied = Buffer.from(match[1], "hex");
    const expected = Buffer.from(token, "hex");
    return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
  }

  async function handle(request, response) {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      sendJson(response, 403, { error: "Local connections only." });
      return;
    }
    if (!authorized(request)) {
      sendJson(response, 401, { error: "Unauthorized." });
      return;
    }

    let url;
    try {
      url = new URL(request.url, "http://127.0.0.1");
    } catch {
      sendJson(response, 400, { error: "Invalid request URL." });
      return;
    }

    try {
      if (request.method === "GET" && url.pathname === "/v1/status") {
        sendJson(response, 200, await handlers.getStatus());
        return;
      }

      if (request.method === "POST" && url.pathname === "/v1/transcriptions") {
        if (!/^application\/json(?:\s*;|$)/i.test(request.headers["content-type"] || "")) {
          throw new BridgeError(415, "Content-Type must be application/json.");
        }
        const payload = await readJsonBody(request);
        const result = await handlers.submitTranscription(payload);
        sendJson(response, result.busy ? 409 : 202, result);
        return;
      }

      const jobPath = /^\/v1\/transcriptions\/([a-f0-9-]{36})$/i.exec(url.pathname);
      if (request.method === "GET" && jobPath) {
        const after = Number(url.searchParams.get("after") || 0);
        if (!Number.isSafeInteger(after) || after < 0) {
          throw new BridgeError(400, "The event cursor must be a non-negative integer.");
        }
        const result = handlers.getTranscription(jobPath[1], after);
        sendJson(response, result ? 200 : 404, result || { error: "Transcription job was not found." });
        return;
      }

      const cancelPath = /^\/v1\/transcriptions\/([a-f0-9-]{36})\/cancel$/i.exec(url.pathname);
      if (request.method === "POST" && cancelPath) {
        sendJson(response, 200, await handlers.cancelTranscription(cancelPath[1]));
        return;
      }

      sendJson(response, 404, { error: "Endpoint not found." });
    } catch (error) {
      sendJson(response, error.statusCode || 500, {
        error: error.statusCode ? error.message : "The local transcription bridge failed."
      });
    }
  }

  async function start() {
    if (server?.listening) {
      return { ready: true, pid: process.pid };
    }

    await fs.promises.mkdir(stateDir, { recursive: true, mode: 0o700 });
    server = http.createServer((request, response) => {
      void handle(request, response);
    });
    server.maxConnections = 16;
    server.keepAliveTimeout = 1000;

    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => {
          server.removeListener("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(0, "127.0.0.1");
      });

      const descriptor = {
        version: 1,
        host: "127.0.0.1",
        port: server.address().port,
        pid: process.pid,
        token
      };
      const temporaryPath = `${metadataPath}.${crypto.randomUUID()}.tmp`;
      await fs.promises.writeFile(temporaryPath, `${JSON.stringify(descriptor)}\n`, { mode: 0o600 });
      await fs.promises.rename(temporaryPath, metadataPath);
      return { ready: true, pid: process.pid };
    } catch (error) {
      server.close();
      server = null;
      throw error;
    }
  }

  async function stop() {
    const currentServer = server;
    server = null;
    if (currentServer?.listening) {
      await new Promise((resolve) => currentServer.close(resolve));
    }

    try {
      const descriptor = JSON.parse(await fs.promises.readFile(metadataPath, "utf8"));
      if (descriptor.token === token) await fs.promises.unlink(metadataPath);
    } catch {
      // The file may already be gone after a forced shutdown or another cleanup.
    }
  }

  return { start, stop };
}

module.exports = { createAgentBridge };
