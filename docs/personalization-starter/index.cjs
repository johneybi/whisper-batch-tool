const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { setTimeout: sleep } = require("node:timers/promises");
const { createClient } = require("./client.cjs");

// Only writes local notes. Replace this transformation with the user's workflow.
async function main() {
  const state = process.env.PERSONALIZATION_STATE_DIR;
  const stop = process.env.PERSONALIZATION_STOP_FILE;
  if (!state || !stop) throw new Error("Start this personalization through the desktop app.");
  const api = createClient();
  const notes = path.join(state, "notes");
  await fs.mkdir(notes, { recursive: true });
  const stopRequested = async () => fs.access(stop).then(() => true, () => false);
  while (!(await stopRequested())) {
    try {
      const runs = await api.list("/runs");
      for (const run of runs.filter(item => item.status === "completed")) {
        if (await stopRequested()) break;
        const result = await api.transcript("runs", run.id);
        const output = path.join(notes, `${run.id}-${result.revision.slice(0,12)}.md`);
        // Publish a complete note atomically. A repeated revision uses the same path.
        if (await fs.access(output).then(() => true, () => false)) continue;
        const temporary = output + "." + randomUUID() + ".tmp";
        try {
          await fs.writeFile(temporary, `# ${run.title || "전사 노트"}\n\n${result.text}\n`, { flag: "wx" });
          await fs.rename(temporary, output);
        } finally {
          await fs.rm(temporary, { force: true });
        }
      }
    } catch (error) {
      if (error.status === 401 || error.status === 403) break;
      console.error("Local transcript unavailable; retrying.");
    }
    if (!(await stopRequested())) await sleep(15000);
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
