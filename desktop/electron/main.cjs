const { app, BrowserWindow, clipboard, dialog, ipcMain, screen, shell, safeStorage } = require("electron");
const { randomUUID } = require("node:crypto");
const path = require("node:path");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const {
  createOutputAccessStore,
  mediaExtensions,
  validatePathArray,
  validateTranscriptionPayload
} = require("./ipcSecurity.cjs");
const { discoverMediaPaths } = require("./mediaDiscovery.cjs");
const { nativePaths, nativeEnvironment } = require("./nativeRuntime.cjs");
const { createLiveServiceManager } = require("./liveService.cjs");
const { createSchedulerManager } = require("./schedulerService.cjs");
const { createExecutionCoordinator } = require("./executionCoordinator.cjs");
const { createAutoTranscriptionManager } = require("./autoTranscriptionService.cjs");
const { createChannelAutomationSettings } = require("./channelAutomationSettings.cjs");
const { createChannelAutomationController } = require("./channelAutomationController.cjs");
const { createChannelAutomationSmoke } = require("./channelAutomationSmoke.cjs");
const { createAgentBridge } = require("./agentBridge.cjs");
const { createRecoveryManager } = require('./recoveryService.cjs');
const { createExtensionManager } = require('./extensions.cjs');
const { PRODUCT_NAME, configureProductStorage } = require("./productIdentity.cjs");
const { createSystemTray } = require("./systemTray.cjs");

configureProductStorage(app);

const rootDir = path.resolve(__dirname, "..", "..");
const desktopDir = path.resolve(__dirname, "..");
const appIconPath = path.join(desktopDir, "public", process.platform === "win32"
  ? "sorok-icon.ico" : "sorok-icon.png");
let mainWindow = null;
let systemTray = null;
let activeWorker = null;
let activeFileRun = null;
let appQuitting = false;
let activeAgentJobId = null;
let activeMediaScan = null;
let agentBridge = null;
function sendWindowEvent(message) {
  if (appQuitting || !mainWindow || mainWindow.isDestroyed()) return;
  const contents = mainWindow.webContents;
  if (contents.isDestroyed() || contents.isCrashed?.()) return;
  contents.send("transcription:event", message);
}

const agentJobs = new Map();
const agentRequestJobs = new Map();
const outputAccess = createOutputAccessStore();
let channelSettings = null;
function getChannelSettings() {
  if (!channelSettings) {
    channelSettings = createChannelAutomationSettings({
      storagePath: path.join(app.getPath("userData"), "channel-automation.json"),
      safeStorageImpl: safeStorage
    });
  }
  return channelSettings;
}
const liveService = createLiveServiceManager({
  getAutomationConfig: () => getChannelSettings().getRuntime(),
  onLog: (message) => {
    if (message) sendWindowEvent({ type: "log", payload: `[live] ${message}` });
  }
});

const execution = createExecutionCoordinator({
  liveService,
  isClosing: () => appQuitting,
  isFileActive: () => Boolean(activeWorker)
});

const automaticTranscription = createAutoTranscriptionManager({
  liveService,
  startRun: (payload) => execution.startLive(payload),
  isClosing: () => appQuitting,
  onLog: (message) => {
    if (message) sendWindowEvent({ type: "log", payload: `[auto] ${message}` });
  }
});

const recovery = createRecoveryManager({liveService,startRun:(payload)=>execution.startLive(payload),
  isClosing:()=>appQuitting,onLog:(payload)=>sendWindowEvent({type:'log',payload})});
const extensions = createExtensionManager({
  root: rootDir,
  registryPath: path.join(nativePaths(rootDir).data, "asr-extension-profiles.json"),
  accessPath: path.join(nativePaths(rootDir).data, "personalization-access.json"),
  endpointPath: path.join(nativePaths(rootDir).data, "native-relay-endpoint.json"),
  environmentFor: () => nativeEnvironment(rootDir),
  onLog: message => sendWindowEvent({ type: "log", payload: message })
});

const channelAutomation = createChannelAutomationController({ getSettings: getChannelSettings,
  liveService, automaticTranscription, isClosing: () => appQuitting,
  isSmoke: () => Boolean(process.env.WHISPER_DESKTOP_SMOKE_REPORT) });
const channelAutomationApi = process.env.WHISPER_DESKTOP_SMOKE_REPORT
  ? createChannelAutomationSmoke() : channelAutomation;

const scheduler = createSchedulerManager({
  liveService,
  startRun: (payload) => execution.startLive(payload),
  powerSaveBlockerImpl: require("electron").powerSaveBlocker,
  onLog: (message) => {
    if (message) sendWindowEvent({ type: "log", payload: `[schedule] ${message}` });
  }
});

function workerEnv() {
  return nativeEnvironment(rootDir);
}

function isMediaPath(filePath) {
  return mediaExtensions.has(path.extname(String(filePath)).replace(".", "").toLowerCase());
}

async function resolveMediaPaths(inputPaths, recursive = true) {
  if (activeMediaScan) {
    activeMediaScan.abort();
  }
  const controller = new AbortController();
  activeMediaScan = controller;
  try {
    return await discoverMediaPaths(inputPaths, {
      fsModule: fs,
      isMediaFile: isMediaPath,
      recursive,
      signal: controller.signal
    });
  } finally {
    if (activeMediaScan === controller) {
      activeMediaScan = null;
    }
  }
}

const mediaDialogExtensions = Array.from(mediaExtensions).sort();

function showStartupSplash(window) {
  const { workArea } = screen.getDisplayMatching(window.getBounds());
  const width = 600;
  const height = 340;
  const splash = new BrowserWindow({
    width, height,
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
    show: false,
    frame: false,
    transparent: true,
    hasShadow: true,
    resizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    backgroundColor: "#00000000",
    webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false }
  });

  let painted = false;
  let introFinished = false;
  let introTimer;
  // Keep a stalled renderer accessible to the user.
  const fallback = setTimeout(reveal, 12_000);

  function reveal() {
    if (!appQuitting && !window.isDestroyed()) window.show();
  }

  function dismiss() {
    clearTimeout(fallback);
    clearTimeout(introTimer);
    if (!splash.isDestroyed()) splash.destroy();
  }

  function finishIntro() {
    introFinished = true;
    if (painted) reveal();
  }

  window.once("closed", dismiss);
  window.once("show", dismiss);
  window.once("ready-to-show", () => {
    painted = true;
    if (introFinished) reveal();
  });
  // A user close cancels startup. destroy() during handoff skips the close event.
  splash.once("close", () => {
    if (!appQuitting && !window.isDestroyed()) window.close();
  });
  splash.webContents.once("render-process-gone", reveal);
  splash.loadFile(path.join(__dirname, "splash", "index.html")).then(() => {
    if (appQuitting || splash.isDestroyed()) return;
    splash.show();
    introTimer = setTimeout(finishIntro, 1800);
  }).catch(reveal);
}

function loadRecoverableWindow(window, devUrl) {
  const contents = window.webContents;
  const isOpen = () => !appQuitting && !window.isDestroyed() && !contents.isDestroyed();
  let lastRestart = -Infinity;
  let loadNumber = 0;
  let showingRecovery = false;

  function recordFailure(failure) {
    const record = { at: new Date().toISOString(), ...failure };
    try {
      fs.writeFileSync(path.join(app.getPath("userData"), "renderer-failure.json"), JSON.stringify(record), "utf8");
    } catch {
      // The failure report must not block restoring the window.
    }
  }

  async function showRecovery() {
    if (!isOpen() || showingRecovery) return;
    showingRecovery = true;
    try {
      if (!window.isVisible() && !process.env.WHISPER_DESKTOP_SMOKE_REPORT) window.show();
      const { response } = await dialog.showMessageBox(window, {
        type: "error", title: PRODUCT_NAME, message: `${PRODUCT_NAME} 화면을 열지 못했습니다.`,
        detail: `화면을 다시 열거나 잠시 후 ${PRODUCT_NAME} 앱을 다시 실행할 수 있습니다.`,
        buttons: ["다시 열기", "나중에"], defaultId: 0, cancelId: 1
      });
      showingRecovery = false;
      if (response === 0) void load();
    } catch {
      showingRecovery = false;
    }
  }

  async function load() {
    if (!isOpen()) return;
    const attempt = ++loadNumber;
    try {
      if (devUrl) await window.loadURL(devUrl);
      else await window.loadFile(path.join(desktopDir, "dist", "index.html"));
    } catch (error) {
      if (!isOpen() || attempt !== loadNumber || error?.code === "ERR_ABORTED") return;
      recordFailure({ kind: "load", code: /^ERR_[A-Z_]+$/.test(error?.code) ? error.code : "UNKNOWN" });
      void showRecovery();
    }
  }

  contents.on("render-process-gone", (_event, { reason, exitCode }) => {
    if (!isOpen()) return;
    recordFailure({ kind: "exit", reason, exitCode });
    const now = Date.now();
    if (now - lastRestart >= 30_000) {
      lastRestart = now;
      void load();
    } else {
      void showRecovery();
    }
  });

  void load();
}

function createWindow({ startup = false } = {}) {
  const smokeReportPath = process.env.WHISPER_DESKTOP_SMOKE_REPORT || "";
  const smokeScreenshotPath = process.env.WHISPER_DESKTOP_SMOKE_SCREENSHOT || "";
  const isolatedDevelopment = process.env.WHISPER_DESKTOP_ISOLATED_DEV === "1";
  const primaryWorktree = isolatedDevelopment && process.env.WHISPER_DESKTOP_PRIMARY_WORKTREE === "1";

  mainWindow = new BrowserWindow({
    width: 1560,
    height: 1120,
    minWidth: 1360,
    minHeight: 900,
    show: !startup && !smokeReportPath,
    frame: false,
    title: primaryWorktree ? `${PRODUCT_NAME} · 주 사용 워크트리` : isolatedDevelopment ? `${PRODUCT_NAME} · 개발 워크트리` : PRODUCT_NAME,
    icon: appIconPath,
    backgroundColor: "#f8fafc",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: primaryWorktree ? ["--isolated-worktree", "--primary-worktree"] : isolatedDevelopment ? ["--isolated-worktree"] : [],
      backgroundThrottling: !smokeReportPath
    }
  });
  if (isolatedDevelopment) mainWindow.on("page-title-updated", event => event.preventDefault());

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (startup && !smokeReportPath) showStartupSplash(mainWindow);
  loadRecoverableWindow(mainWindow, devUrl);

  if (smokeReportPath) {
    mainWindow.webContents.once("did-finish-load", async () => {
      try {
        await mainWindow.webContents.insertCSS("*, *::before, *::after { transition: none !important; animation: none !important; }");
        const smokeWaitMs = Number(process.env.WHISPER_DESKTOP_SMOKE_WAIT_MS || 2500);
        await new Promise((resolve) => setTimeout(resolve, smokeWaitMs));
        const waitForSmokeView = async (expression) => {
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            if (await mainWindow.webContents.executeJavaScript(expression)) return;
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw new Error("Smoke view did not become ready.");
        };
        if (process.env.WHISPER_DESKTOP_SMOKE_VIEW === "channels") {
          await mainWindow.webContents.executeJavaScript(`(() => {
            const button = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === '실시간 전사');
            if (!button) throw new Error('Live workspace button was not rendered.');
            button.click();
          })()`);
          await waitForSmokeView(`Array.from(document.querySelectorAll('button')).some(b => b.innerText.trim() === '채널 자동 전사')`);
          await mainWindow.webContents.executeJavaScript(`(() => {
            const button = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim().includes('채널 자동 전사'));
            if (!button) throw new Error('Channel automation tab was not rendered.');
            button.click();
          })()`);
          await waitForSmokeView(`document.querySelector('nav button[aria-pressed="true"]')?.innerText.trim() === '채널 자동 전사' && document.body.innerText.includes('방송 전환 및 자동 전사 검증 예시')`);
          await mainWindow.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button'))
            .find(button => button.innerText.trim() === '채널 등록').click()`);
          await waitForSmokeView(`Boolean(document.querySelector('input[id$="-channel-id"]:enabled'))`);
        }
        const report = await mainWindow.webContents.executeJavaScript(`
          (() => {
            const bodyText = document.body.innerText || "";
            const buttons = Array.from(document.querySelectorAll("button"))
              .map((button) => button.innerText.trim())
              .filter(Boolean);
            return {
              title: document.querySelector("h1")?.innerText || "",
              width: window.innerWidth,
              height: window.innerHeight,
              hasDropzone: bodyText.includes("오디오나 동영상을 여기에 놓으세요"),
              hasSetup: bodyText.includes("전사 설정"),
              hasTranslateToEnglish: buttons.some(label => label.includes("영어 번역")),
              hasResultPreview: bodyText.includes("결과 미리보기"),
              hasFfmpegReady: Boolean(document.querySelector('[data-ffmpeg="ok"]')),
              hasChannelAutomation: bodyText.includes("채널 자동 전사"),
              hasChannelRegistration: bodyText.includes("채널 ID"),
              hasUpcomingFixture: bodyText.includes("예약 방송 감지 예시"),
              hasValidationFixture: bodyText.includes("방송 전환 및 자동 전사 검증 예시"),
              hasSelectedChannelTab: document.querySelector('nav button[aria-pressed="true"]')?.innerText.trim() === "채널 자동 전사",
              buttons
            };
          })()
        `);

        if (process.env.WHISPER_DESKTOP_SMOKE_VIEW === "channels") {
          if (!report.hasSelectedChannelTab || !report.hasChannelRegistration || !report.hasUpcomingFixture || !report.hasValidationFixture) {
            throw new Error("Channel automation smoke content was not ready.");
          }
          const testPath = path.join(rootDir, ".tmp-smoke", `secure-storage-smoke-${process.pid}.json`);
          let created = false;
          try {
            if (fs.existsSync(testPath)) throw new Error("Smoke settings path was already occupied.");
            const store = createChannelAutomationSettings({ storagePath: testPath, env: {}, safeStorageImpl: safeStorage });
            const proposed = store.prepare({ enabled: false, public_base_url: "", api_key: "smoke-synthetic-key" });
            store.save(proposed);
            created = true;
            const reopened = createChannelAutomationSettings({ storagePath: testPath, env: {}, safeStorageImpl: safeStorage });
            const mode = store.getPublic().secret_persistence;
            report.secretPersistence = mode;
            report.secretStorageVerified = mode === "encrypted"
              ? reopened.getRuntime().api_key === "smoke-synthetic-key"
                && reopened.getRuntime().management_token === proposed.management_token
                && !fs.readFileSync(testPath, "utf8").includes("smoke-synthetic-key")
              : reopened.getRuntime().api_key === "";
            if (!report.secretStorageVerified) throw new Error("Secure settings roundtrip failed.");
          } finally {
            if (created) fs.unlinkSync(testPath);
          }
        }

        if (smokeScreenshotPath) {
          mainWindow.webContents.invalidate();
          await mainWindow.webContents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
          const image = await mainWindow.capturePage();
          await fs.promises.mkdir(path.dirname(smokeScreenshotPath), { recursive: true });
          await fs.promises.writeFile(smokeScreenshotPath, image.toPNG());
          report.screenshotBytes = image.toPNG().length;
          if (process.env.WHISPER_DESKTOP_SMOKE_VIEW === "channels") {
            await mainWindow.webContents.executeJavaScript(`(() => {
              const heading = Array.from(document.querySelectorAll('h3')).find(h => h.innerText.startsWith('발견된 영상'));
              if (!heading) throw new Error('Discovered videos were not rendered.');
              heading.scrollIntoView({ block: 'start', behavior: 'instant' });
            })()`);
            mainWindow.webContents.invalidate();
            await mainWindow.webContents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`);
            const evidenceImage = await mainWindow.capturePage();
            const parsedScreenshot = path.parse(smokeScreenshotPath);
            const evidencePath = path.join(parsedScreenshot.dir, `${parsedScreenshot.name}-evidence${parsedScreenshot.ext}`);
            await fs.promises.writeFile(evidencePath, evidenceImage.toPNG());
            report.evidenceScreenshotBytes = evidenceImage.toPNG().length;
          }
        }

        await fs.promises.mkdir(path.dirname(smokeReportPath), { recursive: true });
        await fs.promises.writeFile(smokeReportPath, JSON.stringify(report, null, 2), "utf8");
        app.quit();
      } catch (error) {
        await fs.promises.mkdir(path.dirname(smokeReportPath), { recursive: true });
        await fs.promises.writeFile(smokeReportPath, JSON.stringify({ error: error.message }, null, 2), "utf8");
        app.exit(1);
      }
    });
  }
}

function runWorker(command, payload = {}, onEvent) {
  return new Promise((resolve, reject) => {
    const child = spawn(nativePaths(rootDir).executable, [command], {
      cwd: rootDir,
      env: workerEnv(),
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stdoutBuffer = "";
    let stderr = "";
    let finalPayload = null;

    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk.toString();
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if (message.type === "done") {
            finalPayload = message.payload ?? null;
          }
          onEvent?.(message);
        } catch (error) {
          onEvent?.({ type: "log", payload: `Unparsed worker output: ${line}` });
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(finalPayload);
      } else {
        reject(new Error(stderr.trim() || `Worker exited with code ${code}`));
      }
    });

    child.stdin.write(JSON.stringify(payload));
    child.stdin.end();
  });
}

const AGENT_JOB_RETENTION_MS = 6 * 60 * 60 * 1000;

function isTranscriptionBusy() {
  return execution.state().busy;
}

function emitTranscriptionEvent(message, agentJobId = null) {
  if (agentJobId) {
    const job = agentJobs.get(agentJobId);
    if (job) {
      const storedMessage = message.type === "frame-progress"
        ? null
        : message.type === "file-state" && message.payload?.previewText
          ? { ...message, payload: { ...message.payload, previewText: "" } }
          : message;
      if (storedMessage) {
        job.events.push({ id: job.nextEventId++, message: storedMessage });
        if (job.events.length > 500) job.events.splice(0, job.events.length - 500);
      }
      job.updatedAt = Date.now();
    }
  }
  sendWindowEvent(message);
}

function pruneAgentJobs() {
  const cutoff = Date.now() - AGENT_JOB_RETENTION_MS;
  for (const [jobId, job] of agentJobs) {
    if (["completed", "failed", "canceled"].includes(job.status) && job.updatedAt < cutoff) {
      agentJobs.delete(jobId);
      if (agentRequestJobs.get(job.requestId) === jobId) agentRequestJobs.delete(job.requestId);
    }
  }

  if (agentJobs.size <= 80) return;
  for (const [jobId, job] of agentJobs) {
    if (agentJobs.size <= 80) break;
    if (!["completed", "failed", "canceled"].includes(job.status)) continue;
    agentJobs.delete(jobId);
    if (agentRequestJobs.get(job.requestId) === jobId) agentRequestJobs.delete(job.requestId);
  }
}

async function getAgentStatus() {
  const liveActive = await liveService.hasActiveRuns();
  const executionState = execution.state();
  const busy = executionState.busy || liveActive;
  return {
    ready: true,
    busy,
    reason: executionState.fileBusy
      ? "file-transcription"
      : executionState.liveStarting || liveActive
        ? "live-transcription"
        : null
  };
}

function getAgentTranscription(jobId, after) {
  pruneAgentJobs();
  const job = agentJobs.get(jobId);
  if (!job) return null;
  return {
    jobId: job.id,
    status: job.status,
    lastEventId: job.nextEventId - 1,
    events: job.events.filter((event) => event.id > after),
    result: job.result,
    error: job.error
  };
}

async function submitAgentTranscription(request) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    const error = new Error("Request must be a JSON object.");
    error.statusCode = 400;
    throw error;
  }
  const requestId = request.requestId;
  if (typeof requestId !== "string" || !/^[a-f0-9-]{32,64}$/i.test(requestId)) {
    const error = new Error("requestId must be a UUID or random hexadecimal ID.");
    error.statusCode = 400;
    throw error;
  }

  pruneAgentJobs();
  const existingJobId = agentRequestJobs.get(requestId);
  if (existingJobId) {
    const existing = agentJobs.get(existingJobId);
    if (existing) return { jobId: existing.id, status: existing.status };
    agentRequestJobs.delete(requestId);
  }

  let safePayload;
  try {
    safePayload = validateTranscriptionPayload(request.payload);
  } catch (error) {
    error.statusCode = 400;
    throw error;
  }

  const status = await getAgentStatus();
  // A concurrent retry may have registered the same request during the probe.
  const currentJobId = agentRequestJobs.get(requestId);
  const currentJob = currentJobId ? agentJobs.get(currentJobId) : null;
  if (currentJob) return { jobId: currentJob.id, status: currentJob.status };
  if (status.busy) return { busy: true, reason: status.reason };

  const jobId = randomUUID();
  const job = {
    id: jobId,
    requestId,
    status: "starting",
    events: [],
    nextEventId: 1,
    result: null,
    error: null,
    updatedAt: Date.now()
  };
  agentJobs.set(jobId, job);
  agentRequestJobs.set(requestId, jobId);

  let task;
  try {
    task = beginTranscription(safePayload, { agentJobId: jobId });
  } catch (error) {
    agentJobs.delete(jobId);
    agentRequestJobs.delete(requestId);
    if (error.statusCode === 409) return { busy: true, reason: "file-transcription" };
    throw error;
  }

  task.then((result) => {
    job.result = result;
    job.status = result?.canceled ? "canceled" : "completed";
    job.updatedAt = Date.now();
    emitTranscriptionEvent({
      type: "agent-job-finished",
      payload: { jobId, status: job.status, result }
    }, jobId);
  }, (error) => {
    job.error = error.message || String(error);
    job.status = "failed";
    job.updatedAt = Date.now();
    emitTranscriptionEvent({
      type: "agent-job-finished",
      payload: { jobId, status: "failed", error: job.error }
    }, jobId);
  });

  return { jobId, status: job.status };
}

const FILE_CANCEL_GRACE_MS = 1500;

async function terminateFileWorkerTree(child, isClosed) {
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    return;
  }

  const terminated = await new Promise((resolve) => {
    const taskkill = process.env.SystemRoot
      ? path.join(process.env.SystemRoot, "System32", "taskkill.exe")
      : "taskkill.exe";
    const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true
    });
    killer.on("error", () => resolve(false));
    killer.on("close", (code) => resolve(code === 0));
  });
  if (!terminated && !isClosed()) child.kill("SIGKILL");
}

function runFileTranscription(payload, run, agentJobId) {
  return new Promise((resolve, reject) => {
    const child = spawn(nativePaths(rootDir).executable, ["transcribe", "--cancel-stdin"], {
      cwd: rootDir,
      env: workerEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true
    });
    activeWorker = child;
    void systemTray?.refresh();

    let stdoutBuffer = "";
    let stderr = "";
    let finalPayload = null;
    let workerError = null;
    let runningFile = null;
    let closed = false;
    let forceTimer;
    let forceStop;
    const completed = { output_files: [], successful_files: [], failed_files: [] };
    const emit = (message) => emitTranscriptionEvent(message, agentJobId);

    run.stopWorker = () => {
      child.stdin.end("cancel\n");
      forceTimer = setTimeout(() => {
        if (closed || !child.pid) return;
        forceStop = terminateFileWorkerTree(child, () => closed).catch((error) => {
          emit({ type: "log", payload: "File worker tree shutdown failed: " + error.message });
        });
      }, FILE_CANCEL_GRACE_MS);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          emit({ type: "log", payload: "Unparsed worker output: " + line });
          continue;
        }
        if (typeof message?.type !== "string") continue;
        if (message.type === "done") {
          finalPayload = message.payload ?? null;
          outputAccess.addOutputFiles(finalPayload?.output_files);
        } else if (message.type === "file-state" && message.payload) {
          const file = message.payload;
          runningFile = file.state === "running" ? file : null;
          if (file.state === "done") {
            outputAccess.addOutputFiles(file.outputFiles);
            completed.output_files.push(...(file.outputFiles ?? []));
            completed.successful_files.push(file.path);
          } else if (file.state === "failed") {
            completed.failed_files.push({ path: file.path, error: file.error });
          }
        }
        emit(message);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { workerError = error; });
    child.stdin.on("error", () => {
      // A worker can exit before reading its input or the cancellation request.
      // Its close event and exit status settle the run.
    });
    child.on("close", async (code, signal) => {
      closed = true;
      run.finished = true;
      clearTimeout(forceTimer);
      if (forceStop) await forceStop;
      if (code === 0 && finalPayload) {
        resolve(finalPayload);
      } else if (run.cancelRequested) {
        if (runningFile) emit({ type: "file-state", payload: { ...runningFile, state: "canceled" } });
        resolve({ ...completed, canceled: true, summary: {
          total: payload.files.length,
          succeeded: completed.successful_files.length,
          failed: completed.failed_files.length
        } });
      } else {
        reject(workerError || new Error(stderr.trim() || `Worker exited with ${signal || `code ${code}`}`));
      }
    });

    child.stdin.write(JSON.stringify(payload) + "\n");
  });
}

async function cancelFileTranscription() {
  const run = activeFileRun;
  if (!run || (run.finished && !run.cancelRequested)) return false;
  if (!run.cancelRequested) {
    run.cancelRequested = true;
    run.stopWorker?.();
  }
  return (await run.task)?.canceled === true;
}

function beginTranscription(payload, { agentJobId = null } = {}) {
  if (appQuitting) {
    const error = new Error("The app is closing and cannot accept a transcription request.");
    error.statusCode = 503;
    throw error;
  }
  if (activeFileRun || isTranscriptionBusy()) {
    const error = new Error("The app is busy with another transcription task.");
    error.statusCode = 409;
    throw error;
  }

  let safePayload;
  try {
    safePayload = validateTranscriptionPayload(payload);
  } catch (error) {
    error.statusCode = 400;
    throw error;
  }

  const run = { cancelRequested: false, finished: false, stopWorker: null, task: null };
  const task = execution.beginFile(() => {
    if (run.cancelRequested) return { canceled: true };
    if (agentJobId) {
      const job = agentJobs.get(agentJobId);
      if (job) {
        job.status = "running";
        job.updatedAt = Date.now();
      }
      emitTranscriptionEvent({
        type: "agent-job-started",
        payload: { jobId: agentJobId, files: safePayload.files, options: safePayload.options }
      }, agentJobId);
    }
    return runFileTranscription(safePayload, run, agentJobId);
  });

  activeFileRun = run;
  activeAgentJobId = agentJobId;
  run.task = task.catch((error) => {
    if (run.cancelRequested && !run.stopWorker) return { canceled: true };
    throw error;
  }).finally(() => {
    activeWorker = null;
    activeFileRun = null;
    activeAgentJobId = null;
    void systemTray?.refresh();
  });
  return run.task;
}

async function startAgentBridge() {
  if (!agentBridge) {
    agentBridge = createAgentBridge({
      stateDir: process.env.WHISPER_STUDIO_BRIDGE_DIR
        ? path.resolve(process.env.WHISPER_STUDIO_BRIDGE_DIR)
        : path.join(app.getPath("userData"), "codex-bridge"),
      handlers: {
        getStatus: getAgentStatus,
        submitTranscription: submitAgentTranscription,
        getTranscription: getAgentTranscription,
        cancelTranscription: async (jobId) => {
          if (!agentJobs.has(jobId)) return { canceled: false, error: "Transcription job was not found." };
          if (activeAgentJobId !== jobId) return { canceled: false };
          return { canceled: await cancelFileTranscription() };
        }
      }
    });
  }
  return agentBridge.start();
}

function restoreWindow() {
  if (appQuitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function startLiveMonitoring() {
  scheduler.start();
  recovery.start();
  try {
    const config = getChannelSettings().getRuntime();
    if (config.enabled && config.api_key && config.public_base_url) automaticTranscription.start();
  } catch {
    sendWindowEvent({ type: "log", payload: "자동 전사 설정을 읽지 못했습니다. 채널 자동 전사 화면을 확인해주세요." });
  }
}

function stopLiveMonitoring() {
  scheduler.stop();
  recovery.stop();
  automaticTranscription.stop();
}

function notifyEngineChange() {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
    mainWindow.webContents.send("live:engineChanged");
  }
}

function installTray() {
  systemTray = createSystemTray({
    electron: require("electron"),
    iconPath: path.join(desktopDir, "public", "sorok-icon.png"),
    restore: restoreWindow,
    getWorker: () => activeWorker,
    cancelFile: cancelFileTranscription,
    liveService,
    scheduler,
    getExecution: execution.state,
    async stopEngine() {
      await liveService.pause(() => execution.state().liveStarting > 0);
      stopLiveMonitoring();
      notifyEngineChange();
    },
    async startEngine() {
      const state = await liveService.resume();
      if (appQuitting) return;
      if (!state.running) throw new Error(state.detail || "실시간 엔진을 시작하지 못했습니다.");
      startLiveMonitoring();
      notifyEngineChange();
    }
  });
}

app.whenReady().then(() => {
  const smoke = Boolean(process.env.WHISPER_DESKTOP_SMOKE_REPORT);
  if (!smoke && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  app.setName(PRODUCT_NAME);
  app.dock?.setIcon(appIconPath);
  createWindow({ startup: true });
  if (!smoke) {
    startLiveMonitoring();
    extensions.start();
    try {
      installTray();
    } catch (error) {
      console.warn("시스템 트레이 초기화 실패", error.message);
    }
  }
  app.on("activate", restoreWindow);
  app.on("second-instance", restoreWindow);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", (event) => {
  appQuitting = true;
  systemTray?.destroy();
  systemTray = null;
  stopLiveMonitoring();
  extensions.stop();
  liveService.shutdown({ permanent: true });
  if (activeFileRun) {
    event.preventDefault();
    void cancelFileTranscription().catch(error => {
      console.warn("종료 중 파일 전사 정리 실패", error.message);
    }).then(() => app.quit());
  }
  void agentBridge?.stop().catch(() => undefined);
});

ipcMain.handle("clipboard:writeText", async (_event, text) => {
  if (typeof text !== "string") throw new TypeError("Clipboard text must be a string.");
  await clipboard.writeText(text);
});

ipcMain.handle("dialog:addFiles", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openFile", "multiSelections"],
    filters: [
      { name: "Audio and video files", extensions: mediaDialogExtensions },
      { name: "All files", extensions: ["*"] }
    ]
  });
  if (result.canceled) return [];
  return (await resolveMediaPaths(result.filePaths, false)).files;
});

ipcMain.handle("dialog:addFolder", async (_event, recursive) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory"]
  });
  if (result.canceled || !result.filePaths[0]) return [];
  return (await resolveMediaPaths([result.filePaths[0]], Boolean(recursive))).files;
});

ipcMain.handle("files:resolveDroppedPaths", async (_event, paths, recursive) => {
  const inputPaths = validatePathArray(paths, "paths", { allowEmpty: true });
  return resolveMediaPaths(inputPaths, Boolean(recursive));
});

ipcMain.handle("files:cancelResolve", async () => {
  activeMediaScan?.abort();
  return true;
});

ipcMain.handle("dialog:selectOutputFolder", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ["openDirectory", "createDirectory"]
  });
  return result.canceled ? "" : result.filePaths[0];
});

ipcMain.handle("app:rendererReady", async () => {
  try {
    return await startAgentBridge();
  } catch (error) {
    return { ready: false, detail: error.message || String(error) };
  }
});

ipcMain.handle("app:selfTest", async () => {
  return runWorker("self-test");
});

ipcMain.handle("app:runtimeInfo", async () => {
  return runWorker("runtime-info");
});
ipcMain.handle("extensions:list", () => extensions.list());
ipcMain.handle("extensions:install", (_event, id) => extensions.install(id));
ipcMain.handle("extensions:setEnabled", (_event, id, enabled) => extensions.setEnabled(id, enabled));
ipcMain.handle("extensions:guide", async (_event, id) => {
  const error = await shell.openPath(extensions.guidePath(id));
  if (error) throw new Error(error);
});
ipcMain.handle("personalization:developerGuide", async () => {
  const error = await shell.openPath(path.join(rootDir,"docs","PERSONALIZATION.md"));
  if (error) throw new Error(error);
});
ipcMain.handle("personalization:folder", async () => {
  const folder=path.join(rootDir,"services","personalizations");
  const real=fs.realpathSync(folder);
  const relative=path.relative(fs.realpathSync(rootDir),real);
  if (!relative||relative===".."||relative.startsWith(".."+path.sep)||path.isAbsolute(relative)) throw new Error("개인화 모듈 폴더가 앱 경로를 벗어났습니다.");
  const error=await shell.openPath(folder);
  if(error)throw new Error(error);
});

ipcMain.handle("live:initialize", async () => {
  if (process.env.WHISPER_DESKTOP_SMOKE_REPORT) return { ready: true, running: true, detail: "화면 검증용 모의 엔진" };
  return liveService.paused ? liveService.readiness() : liveService.initialize();
});

ipcMain.handle("live:listRuns", async (_event, includeHistory) => process.env.WHISPER_DESKTOP_SMOKE_REPORT ? [] : liveService.listRuns(includeHistory === true));

ipcMain.handle("live:start", async (_event, payload) => execution.startLive(payload));
ipcMain.handle("automation:state", async () => channelAutomationApi.getState());
ipcMain.handle("automation:settings", async (_event, payload) => channelAutomationApi.saveSettings(payload));
ipcMain.handle("automation:register", async (_event, payload) => channelAutomationApi.registerChannel(payload));
ipcMain.handle("automation:disable", async (_event, channelId) => channelAutomationApi.disableChannel(channelId));
ipcMain.handle("automation:stopVideo", async (_event, videoId) => channelAutomationApi.stopVideo(videoId));

ipcMain.handle("live:stop", async (_event, runId) => liveService.stopRun(runId));

ipcMain.handle("live:asrOptions", () => process.env.WHISPER_DESKTOP_SMOKE_REPORT ? [] : liveService.listAsrOptions());
ipcMain.handle("live:appInputs", () => liveService.listAppInputs());
ipcMain.handle("live:chat", (_event, runId) => liveService.getChat(runId));
ipcMain.handle("live:importChat", async (_event, runId, offsetSeconds) => {
  if (typeof runId !== "string" || !/^[a-f0-9]{12}$/i.test(runId) || !Number.isInteger(offsetSeconds) || Math.abs(offsetSeconds) > 86400) {
    throw new Error("공개 채팅 가져오기 설정을 확인해주세요.");
  }
  const selected = await dialog.showOpenDialog(mainWindow, {
    title: "Zoom 저장 채팅 가져오기", properties: ["openFile"], filters: [{ name: "Zoom 채팅", extensions: ["txt"] }]
  });
  if (selected.canceled || !selected.filePaths.length) return null;
  const file = selected.filePaths[0];
  const stats = await fs.promises.stat(file);
  if (!stats.isFile() || stats.size > 2_000_000) throw new Error("2MB 이하의 Zoom 채팅 텍스트 파일을 선택하세요.");
  const buffer = await fs.promises.readFile(file);
  const encoding = buffer[0] === 0xff && buffer[1] === 0xfe ? "utf-16le"
    : buffer[0] === 0xfe && buffer[1] === 0xff ? "utf-16be" : "utf-8";
  const text = new TextDecoder(encoding, { fatal: true }).decode(buffer);
  return liveService.importChat(runId, text, offsetSeconds);
});
ipcMain.handle("live:recordingFolder", async (_event, runId) => {
  const directory = await liveService.localRecordingDirectory(runId);
  const error = await shell.openPath(directory);
  if (error) throw new Error(error);
});

ipcMain.handle("schedule:list", async () => scheduler.listSchedules());

ipcMain.handle("schedule:create", async (_event, payload) => scheduler.createSchedule(payload));

ipcMain.handle("schedule:cancel", async (_event, scheduleId) => scheduler.cancelSchedule(scheduleId));

ipcMain.handle("schedule:delete", async (_event, scheduleId) => scheduler.deleteSchedule(scheduleId));

ipcMain.handle("window:trayAvailable", () => Boolean(systemTray));
ipcMain.handle("window:hideToTray", () => {
  if (!systemTray || !mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.hide();
  void systemTray.refresh();
  return true;
});

ipcMain.handle("window:minimize", () => {
  mainWindow?.minimize();
});

ipcMain.handle("window:toggleMaximize", () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
    return false;
  }
  mainWindow.maximize();
  return true;
});

ipcMain.handle("window:close", () => {
  mainWindow?.close();
});

ipcMain.handle("shell:openPath", async (_event, targetPath) => {
  if (!targetPath) return;
  const allowedPath = outputAccess.assertShellOutputTarget(targetPath);
  await shell.openPath(allowedPath);
});

ipcMain.handle("shell:showItemInFolder", async (_event, filePath) => {
  if (!filePath) return;
  const allowedPath = outputAccess.assertShellOutputTarget(filePath, { requireFile: true });
  shell.showItemInFolder(allowedPath);
});

ipcMain.handle("fs:readTextFile", async (_event, filePath) => {
  if (!filePath) return "";
  const resolved = outputAccess.assertReadableOutputFile(filePath);
  return fs.promises.readFile(resolved, "utf8");
});

ipcMain.handle("transcription:start", async (_event, payload) => {
  return beginTranscription(payload);
});

ipcMain.handle("transcription:cancel", () => cancelFileTranscription());
