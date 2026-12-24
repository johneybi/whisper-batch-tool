import { randomUUID, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import ipaddr from "ipaddr.js";
import { Webhook } from "standardwebhooks";
import { z } from "zod";
import { digest, TERMINAL } from "./transcripts.js";

export const eventArguments = z.object({
  run_id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  min_interval_seconds: z.number().int().min(30).max(3600).default(60),
}).strict();

export const eventDefinition = {
  name: "transcript.updated",
  description: "New transcript text, a correction, or completion of one shared broadcast. Sends metadata at most once per min_interval_seconds; final statuses bypass that interval. Read the transcript with your own cursor after an event. Delivery has no replay after outages; read_live_transcript recovers the current text.",
  delivery: ["webhook"],
  inputSchema: z.toJSONSchema(eventArguments, { target: "draft-7" }),
  payloadSchema: {
    type: "object", additionalProperties: false,
    properties: { run_id: { type: "string" }, title: { type: "string" }, status: { type: "string" },
      sequence: { type: "integer" }, updated_at: { type: "string" }, total_chars: { type: "integer" } },
    required: ["run_id", "title", "status", "sequence", "updated_at", "total_chars"],
  },
};

export function validateCallback(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash
    || (url.port && url.port !== "443") || url.href.length > 2048) {
    throw new Error("Callback must be an HTTPS URL on port 443 without credentials or a fragment.");
  }
  return url;
}

export function isPublicAddress(address) {
  try { return ipaddr.process(address).range() === "unicast"; } catch { return false; }
}

// Resolve at each connection, reject every non-public answer, then pin the socket
// to that answer. TLS still verifies the original hostname. Never follow redirects.
export async function webhookPost(target, options, resolve = lookup) {
  const url = validateCallback(target);
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const records = await resolve(hostname, { all: true, verbatim: true });
  if (!records.length || records.some(({ address }) => !isPublicAddress(address))) {
    throw new Error("Callback resolved to a non-public address.");
  }
  const chosen = records[0];
  return new Promise((resolveResponse, reject) => {
    const request = https.request(url, {
      method: "POST", headers: options.headers, signal: AbortSignal.timeout(10000),
      lookup(_hostname, lookupOptions, done) {
        if (lookupOptions.all) done(null, [chosen]);
        else done(null, chosen.address, chosen.family);
      },
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > 32768) { response.destroy(new Error("Callback response is too large.")); return; }
        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => resolveResponse({
        status: response.statusCode, ok: response.statusCode >= 200 && response.statusCode < 300,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    request.on("error", reject);
    request.end(options.body);
  });
}

function signingKey(secret) {
  if (typeof secret !== "string" || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) {
    throw new Error("A whsec_ Standard Webhooks signing secret is required.");
  }
  const key = Buffer.from(secret.slice(6), "base64");
  if (key.length < 24 || key.length > 64) throw new Error("Webhook signing key must contain 24–64 bytes.");
  return secret;
}

export async function sendSigned(post, subscription, payload, now = Date.now()) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 262144) throw new Error("Webhook exceeds 256 KiB.");
  const id = payload.eventId ?? `verify_${randomUUID()}`;
  const date = new Date(now);
  let signature = new Webhook(subscription.secret).sign(id, date, body);
  if (subscription.previous_secret && subscription.rotation_until > now) {
    signature += ` ${new Webhook(subscription.previous_secret).sign(id, date, body)}`;
  }
  return post(subscription.url, { body, headers: {
    "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)),
    "webhook-id": id, "webhook-timestamp": String(Math.floor(now / 1000)),
    "webhook-signature": signature, "X-MCP-Subscription-Id": subscription.id,
  } });
}

function fingerprint(run) { return digest(JSON.stringify([run.status, run.transcript || ""])); }

export class TranscriptEvents {
  constructor({ engine, stateDir, principal, post = webhookPost, now = Date.now, onError = () => {} }) {
    this.engine = engine; this.stateDir = stateDir; this.principal = principal;
    this.post = post; this.now = now; this.onError = onError;
    this.file = path.join(stateDir, "subscriptions.json");
    this.subscriptions = new Map(); this.saves = Promise.resolve(); this.busy = false;
  }

  async initialize() {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    try {
      const stored = JSON.parse(await readFile(this.file, "utf8"));
      if (stored.version !== 1 || !Array.isArray(stored.subscriptions)) throw new Error("Invalid subscription storage.");
      for (const sub of stored.subscriptions) {
        if (sub.principal === this.principal && sub.expires_at > this.now()) this.subscriptions.set(sub.id, sub);
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  save() {
    const value = JSON.stringify({ version: 1, subscriptions: [...this.subscriptions.values()] });
    const write = async () => {
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      await writeFile(temporary, value, { mode: 0o600 });
      await rename(temporary, this.file);
    };
    this.saves = this.saves.then(write, write);
    return this.saves;
  }

  identity(name, args, url) { return digest(JSON.stringify([this.principal, name, args, url])); }

  async subscribe(params) {
    if (params.name !== eventDefinition.name || params.delivery?.mode !== "webhook") throw new Error("Unsupported event or delivery mode.");
    if (params.cursor != null) throw new Error("Transcript events do not support replay cursors. Use read_live_transcript to recover.");
    const args = eventArguments.parse(params.arguments);
    const url = validateCallback(params.delivery.url).href;
    const secret = signingKey(params.delivery.secret);
    const id = this.identity(params.name, args, url);
    if (!this.subscriptions.has(id) && this.subscriptions.size >= 64) throw new Error("Subscription limit reached.");
    if (params.ttlMs !== undefined && params.ttlMs !== null
      && (!Number.isSafeInteger(params.ttlMs) || params.ttlMs <= 0)) throw new Error("ttlMs must be a positive integer or null.");
    const lifetime = Math.min(86400000, Math.max(60000, params.ttlMs ?? 86400000));
    const run = await this.engine.run(args.run_id);
    const sub = { ...this.subscriptions.get(id), id, principal: this.principal, arguments: args,
      url, secret, expires_at: this.now() + lifetime, paused: false, attempts: 0,
      next_attempt: 0, last_sent: this.subscriptions.get(id)?.last_sent ?? 0,
      fingerprint: this.subscriptions.get(id)?.fingerprint ?? fingerprint(run) };
    const previousSecret = this.subscriptions.get(id)?.secret;
    if (previousSecret && previousSecret !== secret) {
      sub.previous_secret = previousSecret; sub.rotation_until = this.now() + 300000;
    }
    const challenge = randomUUID();
    const verification = await sendSigned(this.post, sub, { type: "verification", challenge }, this.now());
    let echoed;
    try { echoed = JSON.parse(verification.body).challenge; } catch { /* fail below */ }
    const received = Buffer.from(typeof echoed === "string" ? echoed : "");
    const expected = Buffer.from(challenge);
    if (!verification.ok || received.length !== expected.length || !timingSafeEqual(received, expected)) {
      const error = new Error("Callback verification failed.");
      error.rpcCode = -32015; error.rpcData = { reason: "challenge_failed" }; throw error;
    }
    this.subscriptions.set(id, sub);
    await this.save();
    return { id, refreshBefore: new Date(sub.expires_at).toISOString(), cursor: null, truncated: false };
  }

  async unsubscribe(params) {
    if (params.name !== eventDefinition.name || params.delivery?.mode !== "webhook") throw new Error("Unsupported event or delivery mode.");
    const args = eventArguments.parse(params.arguments);
    const url = validateCallback(params.delivery.url).href;
    this.subscriptions.delete(this.identity(params.name, args, url));
    await this.save();
    return {};
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      let dirty = false;
      for (const [id, sub] of this.subscriptions) {
        if (sub.expires_at <= this.now() || sub.principal !== this.principal) {
          this.subscriptions.delete(id); dirty = true;
        }
      }
      const active = [...this.subscriptions.values()].filter((sub) => !sub.paused);
      if (!active.length) { if (dirty) await this.save(); return; }
      const runs = new Map();
      for (const id of new Set(active.map((sub) => sub.arguments.run_id))) {
        try { runs.set(id, await this.engine.run(id)); }
        catch { this.onError("A subscribed broadcast could not be read; other subscriptions will continue."); }
      }
      for (const sub of active) {
        const run = runs.get(sub.arguments.run_id);
        if (!run || !this.subscriptions.has(sub.id)) continue;
        const current = fingerprint(run);
        if (!sub.pending && current !== sub.fingerprint
          && (TERMINAL.has(run.status) || this.now() - sub.last_sent >= sub.arguments.min_interval_seconds * 1000)) {
          sub.pending = { fingerprint: current, event: {
            eventId: `evt_${randomUUID()}`, name: eventDefinition.name,
            timestamp: new Date(this.now()).toISOString(), cursor: null,
            data: { run_id: run.id, title: run.title || "", status: run.status,
              sequence: run.sequence ?? 0, updated_at: run.updated_at || new Date(this.now()).toISOString(),
              total_chars: Array.from(run.transcript || "").length },
          } };
          await this.save(); // Persist the stable event ID before the first attempt.
        }
        if (!sub.pending || sub.next_attempt > this.now()) continue;
        try {
          const result = await sendSigned(this.post, sub, sub.pending.event, this.now());
          if (!result.ok) {
            if (result.status === 410 || result.status === 413) sub.paused = true;
            throw new Error(`Webhook delivery returned HTTP ${result.status}.`);
          }
          sub.fingerprint = sub.pending.fingerprint; sub.pending = null;
          sub.last_sent = this.now(); sub.attempts = 0; sub.next_attempt = 0;
        } catch {
          sub.attempts += 1;
          sub.next_attempt = this.now() + Math.min(60000, 1000 * 2 ** sub.attempts);
          if (sub.attempts >= 5) sub.paused = true;
          this.onError(sub.paused ? "A webhook subscription paused after failed delivery; reconnect or refresh it." : "Webhook delivery failed; retry scheduled.");
        }
        dirty = true;
      }
      if (dirty) await this.save();
    } finally { this.busy = false; }
  }

  start() {
    this.timer = setInterval(() => { void this.tick().catch(() => this.onError("Transcript event monitor could not reach the live engine or persist state.")); }, 2000);
    this.timer.unref();
  }

  async close() {
    clearInterval(this.timer);
    while (this.busy) await new Promise((resolve) => setTimeout(resolve, 25));
    await this.saves;
  }
}
