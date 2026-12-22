// Dependency-free client for the local personalization API v1.
const fs = require("node:fs/promises");

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function createClient({
  endpointFile = process.env.PERSONALIZATION_ENDPOINT_FILE,
  token = process.env.PERSONALIZATION_API_TOKEN,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!endpointFile || !token) throw new Error("Activate this module in the app first.");

  async function request(route, query = {}, body, binary = false) {
    const endpoint = JSON.parse(await fs.readFile(endpointFile, "utf8"));
    if (endpoint.runtime !== "rust" || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
      throw new Error("The local transcript engine is not ready.");
    }
    const url = new URL(`http://127.0.0.1:${endpoint.port}/api/personalization/v1${route}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    const response = await fetchImpl(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
      redirect: "error"
    });
    if (binary && response.ok) return Buffer.from(await response.arrayBuffer());
    const value = await response.json();
    if (!response.ok) throw new ApiError(response.status, value.detail || "Local API request failed");
    return value;
  }

  const get = (route, query = {}) => request(route, query);

  async function list(route) {
    const items = [];
    let offset = 0;
    do {
      const page = await get(route, { offset, limit: 100 });
      items.push(...page.items);
      offset = page.next_offset;
    } while (offset !== null);
    return items;
  }

  async function transcript(collection, id) {
    if (!["runs", "files"].includes(collection) || !/^[a-f0-9-]{8,64}$/i.test(id)) {
      throw new Error("Invalid transcript ID");
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let offset = 0, revision, format, text = "";
      try {
        do {
          const page = await get(`/${collection}/${id}/transcript`, { offset, limit: 20000, revision });
          revision = page.revision;
          format = page.format;
          text += page.text;
          offset = page.next_offset;
        } while (offset !== null);
        return { revision, format, text };
      } catch (error) {
        if (error.status !== 409 || attempt > 0) throw error;
      }
    }
  }
  return {
    capabilities: () => get(""), get, list, transcript,
    post: (route, body) => request(route, {}, body),
    bytes: (route) => request(route, {}, undefined, true)
  };
}

module.exports = { createClient, ApiError };
