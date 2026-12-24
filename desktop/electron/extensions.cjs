const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomBytes, createHash } = require("node:crypto");
const PERMISSIONS = new Set(["transcripts.public.read","transcripts.private.read","transcripts.files.read","chat.public.read","audio.retained.read","audio.review.request"]);
const digest = value => createHash("sha256").update(value).digest("hex");

function inside(root, relative) {
  if (typeof relative !== "string" || !relative || path.isAbsolute(relative)) return null;
  const resolved = path.resolve(root, relative);
  const difference = path.relative(root, resolved);
  return difference && !difference.startsWith(".." + path.sep) && difference !== ".." && !path.isAbsolute(difference) ? resolved : null;
}

function discoverExtensions(root, { fsImpl = fs, env = process.env, platform = process.platform } = {}) {
  const result = [];
  for (const [folder,personalOnly] of [["extensions",false],["personalizations",true]]) {
  const extensionRoot = path.join(root, "services", folder);
  let entries;
  try { entries = fsImpl.readdirSync(extensionRoot, { withFileTypes: true }); }
  catch { continue; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink?.()) continue;
    const directory = path.join(extensionRoot, entry.name);
    const personal = personalOnly || fsImpl.existsSync(path.join(directory,"personalization.json"));
    let manifest;
    try {
      manifest = JSON.parse(fsImpl.readFileSync(path.join(directory, personal ? "personalization.json" : "extension.json"), "utf8"));
    } catch {
      continue;
    }
    const args=manifest?.arguments ?? [];
    if (manifest?.version !== 1 || manifest.id !== entry.name || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(manifest.id) || !Array.isArray(args)
      || !args.every(arg => typeof arg === "string") || result.some(value=>value.id===manifest.id)) continue;
    const permissions=Array.isArray(manifest.permissions)?[...new Set(manifest.permissions)].sort():[];
    if (personal && (manifest.apiVersion!==1 || !Array.isArray(manifest.permissions)
      || permissions.some(scope=>!PERMISSIONS.has(scope)) || !["node","executable"].includes(manifest.entrypoint?.type))) continue;
    const executable = inside(directory, personal?manifest.entrypoint.path:manifest.executable);
    const stateDirectory = manifest.stateDirectory ?? (personal ? ".state" : null);
    const state = typeof stateDirectory === "string" && !path.isAbsolute(stateDirectory)
      ? inside(root,path.relative(root,path.resolve(directory,stateDirectory))) : null;
    if (!executable || !state) continue;
    const configuration = manifest.configurationFile?inside(state,manifest.configurationFile):null;
    const stop = inside(state, manifest.stopFile || "stop");
    const heartbeat = inside(state, manifest.heartbeatFile || "status.json");
    const activation = inside(state, manifest.activationFile || "desktop-enabled");
    if ((!personal || manifest.configurationFile)&&!configuration || !stop || !heartbeat || !activation) continue;
    const override = typeof manifest.executableEnvironment === "string" && env[manifest.executableEnvironment];
    const binary = personal?executable:(override || executable + (platform === "win32" ? ".exe" : ""));
    const profile = inside(directory, manifest.asrProfile);
    const requiredFiles = Array.isArray(manifest.requiredFiles)
      ? manifest.requiredFiles.map(file => inside(directory, file)) : [];
    if (requiredFiles.some(file => !file)) continue;
    const installSteps = Array.isArray(manifest.installSteps)
      ? manifest.installSteps.map(step => ({
        label: typeof step?.label === "string" ? step.label : "설치",
        script: inside(directory, step?.script)
      })) : [];
    if (installSteps.some(step => !step.script || path.extname(step.script).toLowerCase() !== ".ps1")) continue;
    result.push({
      id: manifest.id,
      displayName: manifest.displayName || manifest.id,
      description: typeof manifest.description === "string" ? manifest.description : "",
      binary, configuration, stop, heartbeat, profile, activation, state, directory, personal, permissions,
      entrypointType:personal?manifest.entrypoint.type:"executable",
      manualInIsolated: manifest.manualInIsolated !== false,
      requiredFiles, installSteps,
      guide: inside(directory, manifest.guide),
      args,
      disabled: env.WHISPER_EXTENSIONS_DISABLE_AUTO === "1" ||
        typeof manifest.disableAutoEnvironment === "string" && env[manifest.disableAutoEnvironment] === "1"
    });
  }
  }
  return result;
}

function isInstalled(extension, fsImpl) {
  return fsImpl.existsSync(extension.binary) && extension.requiredFiles.every(file => fsImpl.existsSync(file));
}

function hasApproval(extension, fsImpl) {
  if (fsImpl.existsSync(extension.stop)) return false;
  try {
    const value=JSON.parse(fsImpl.readFileSync(extension.activation,"utf8"));
    return value.version===1 && Array.isArray(value.permissions)
      && JSON.stringify(value.permissions)===JSON.stringify(extension.permissions);
  } catch { return false; }
}

function installedAsrProfiles(root, options = {}) {
  const fsImpl = options.fsImpl || fs;
  return discoverExtensions(root, options)
    .filter(extension => extension.profile && isInstalled(extension, fsImpl)
      && extension.configuration && fsImpl.existsSync(extension.configuration) && !fsImpl.existsSync(extension.stop)
      && fsImpl.existsSync(extension.profile) && (!extension.personal || hasApproval(extension,fsImpl)))
    .map(extension => extension.profile);
}

function createExtensionManager({
  root, fsImpl = fs, spawnImpl = spawn, now = Date.now, setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval, onLog = () => {}, env = process.env,
  platform = process.platform, environmentFor = () => env, registryPath = null,
  accessPath = null, endpointPath = null, nodeExecutable = process.execPath
}) {
  let timer = null;
  const lastLaunch = new Map();
  const reportedMissing = new Set();
  const installs = new Map();
  const progress = new Map();
  const errors = new Map();
  const sessions = new Map();
  const manualStarts = new Set();
  let lastRegistry = null;
  let lastAccess = null;

  function discover() {
    return discoverExtensions(root, { fsImpl, env, platform });
  }

  function get(id) {
    if (typeof id !== "string") throw new Error("유효한 확장 기능을 선택해 주세요.");
    const extension = discover().find(item => item.id === id);
    if (!extension) throw new Error("확장 기능을 찾을 수 없습니다.");
    return extension;
  }

  function configured(extension) {
    return !extension.configuration || fsImpl.existsSync(extension.configuration);
  }

  function approved(extension) {
    if (fsImpl.existsSync(extension.stop)) return false;
    if (!extension.personal) return configured(extension) || fsImpl.existsSync(extension.activation);
    return hasApproval(extension, fsImpl);
  }

  function canRun(extension) {
    return (!extension.disabled || extension.personal && extension.manualInIsolated && manualStarts.has(extension.id)) && !installs.has(extension.id) && configured(extension)
      && approved(extension) && isInstalled(extension,fsImpl);
  }

  // All filesystem mutation targets are selected by the local manifest, never by
  // a renderer-supplied path. Reject an existing junction outside the product.
  function assertLocalTarget(target) {
    if (!inside(root, path.relative(root, target))) throw new Error("확장 저장 경로가 앱 폴더를 벗어났습니다.");
    if (typeof fsImpl.lstatSync === "function") {
      try {
        if (fsImpl.lstatSync(target).isSymbolicLink()) throw new Error("확장 파일에 심볼릭 링크를 사용할 수 없습니다.");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    if (typeof fsImpl.realpathSync !== "function") return;
    const actualRoot = fsImpl.realpathSync(root);
    let existing = target;
    while (!fsImpl.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) throw new Error("확장 저장 경로를 확인할 수 없습니다.");
      existing = parent;
    }
    const actual = fsImpl.realpathSync(existing);
    if (actual !== actualRoot && !inside(actualRoot, path.relative(actualRoot, actual))) {
      throw new Error("확장 저장 경로가 앱 폴더를 벗어났습니다.");
    }
  }

  function syncProfiles() {
    if (!registryPath) return;
    const json = JSON.stringify(discover().filter(extension => extension.profile && (!extension.personal || approved(extension))).map(extension => ({
      profile: extension.profile, binary: extension.binary, configuration: extension.configuration || extension.activation,
      stop: extension.stop, requiredFiles: extension.requiredFiles
    })));
    if (json === lastRegistry && fsImpl.existsSync(registryPath)) return;
    try {
      assertLocalTarget(registryPath);
      fsImpl.mkdirSync(path.dirname(registryPath), { recursive: true });
      const temporary = registryPath + ".tmp";
      assertLocalTarget(temporary);
      fsImpl.writeFileSync(temporary, json, "utf8");
      fsImpl.renameSync(temporary, registryPath);
      lastRegistry = json;
    } catch (error) {
      onLog("확장 용어 프로필 동기화 실패 · " + error.message);
    }
  }

  function writeAccess() {
    if (!accessPath) return false;
    const json=JSON.stringify({version:1,grants:[...sessions.values()].map(session=>session.grant)});
    if (json===lastAccess && fsImpl.existsSync(accessPath)) return true;
    try {
      assertLocalTarget(accessPath);
      fsImpl.mkdirSync(path.dirname(accessPath),{recursive:true});
      const temporary=accessPath+".tmp";
      assertLocalTarget(temporary);
      fsImpl.writeFileSync(temporary,json,"utf8");
      fsImpl.renameSync(temporary,accessPath);
      lastAccess=json;
      return true;
    } catch(error) {
      onLog("개인화 API 사용 권한 저장 실패 · "+error.message);
      return false;
    }
  }

  function revoke(id) {
    const session=sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    writeAccess();
    try { session.child?.kill(); } catch {}
  }

  function moduleEnvironment(extension,token) {
    const allowed=new Set(["path","systemroot","windir","temp","tmp","userprofile","localappdata","appdata","programfiles","programfiles(x86)","comspec","pathext","processor_architecture","lang","tz"]);
    const safe=Object.fromEntries(Object.entries(environmentFor()).filter(([key])=>allowed.has(key.toLowerCase())));
    if (extension.entrypointType==="node") safe.ELECTRON_RUN_AS_NODE="1";
    return {...safe,PERSONALIZATION_API_VERSION:"1",PERSONALIZATION_MODULE_ID:extension.id,
      PERSONALIZATION_API_TOKEN:token,PERSONALIZATION_ENDPOINT_FILE:endpointPath,
      PERSONALIZATION_STATE_DIR:extension.state,PERSONALIZATION_STOP_FILE:extension.stop};
  }

  function launchPersonal(extension) {
    if (!accessPath || !endpointPath) throw new Error("개인화 API가 준비되지 않았습니다.");
    assertLocalTarget(extension.binary);
    assertLocalTarget(extension.activation);
    const token=randomBytes(32).toString("hex");
    const session={grant:{module:extension.id,token_hash:digest(token),scopes:extension.permissions,
      stop_file:extension.stop,activation_file:extension.activation,activation_hash:digest(fsImpl.readFileSync(extension.activation))}};
    sessions.set(extension.id,session);
    if (!writeAccess()) {sessions.delete(extension.id);throw new Error("개인화 API 권한을 저장할 수 없습니다.");}
    try {
      const node=extension.entrypointType==="node";
      const child=spawnImpl(node?nodeExecutable:extension.binary,node?[extension.binary,...extension.args]:extension.args,
        {cwd:extension.directory,windowsHide:true,stdio:"ignore",env:moduleEnvironment(extension,token)});
      session.child=child;
      const done=()=>{
        if (sessions.get(extension.id)===session) {sessions.delete(extension.id);writeAccess();}
      };
      child.on("error",error=>{errors.set(extension.id,"개인화 실행 실패 · "+error.message);done();});
      child.on("exit",done);
      child.unref();
    } catch(error) {
      sessions.delete(extension.id);
      writeAccess();
      throw error;
    }
  }

  function status(extension) {
    const installed = isInstalled(extension, fsImpl);
    const configurationReady = configured(extension);
    const enabled = installed && approved(extension);
    let recentHeartbeat = false;
    try {
      recentHeartbeat = now() - fsImpl.statSync(extension.heartbeat).mtimeMs < 90000;
    } catch {}
    return {
      id: extension.id, name: extension.displayName, description: extension.description,
      installed, configured: configurationReady, enabled, autoBlocked: extension.disabled && !(extension.personal && extension.manualInIsolated && manualStarts.has(extension.id)),
      personal:extension.personal, permissions:extension.permissions, manualInIsolated:extension.manualInIsolated,
      reapproval:extension.personal && fsImpl.existsSync(extension.activation) && !approved(extension) && !fsImpl.existsSync(extension.stop),
      installable: platform === "win32" && extension.installSteps.length > 0,
      installing: progress.has(extension.id), progress: progress.get(extension.id) || null,
      error: errors.get(extension.id) || "",
      recentHeartbeat: enabled && configurationReady && (extension.personal?sessions.has(extension.id):!extension.disabled && recentHeartbeat),
      hasGuide: Boolean(extension.guide && fsImpl.existsSync(extension.guide))
    };
  }

  function changeIntent(extension, enabled) {
    assertLocalTarget(extension.stop);
    assertLocalTarget(extension.activation);
    fsImpl.mkdirSync(extension.state, { recursive: true });
    if (enabled) {
      fsImpl.writeFileSync(extension.activation, extension.personal?JSON.stringify({version:1,permissions:extension.permissions}):"", "utf8");
      if (fsImpl.existsSync(extension.stop)) fsImpl.unlinkSync(extension.stop);
    } else {
      fsImpl.writeFileSync(extension.stop, "", "utf8");
      if (fsImpl.existsSync(extension.activation)) fsImpl.unlinkSync(extension.activation);
    }
  }

  function setEnabled(id, enabled) {
    if (typeof enabled !== "boolean") throw new Error("활성화 상태가 올바르지 않습니다.");
    const extension = get(id);
    if (installs.has(id)) throw new Error("설치가 끝난 뒤 변경해 주세요.");
    if (enabled && !isInstalled(extension, fsImpl)) throw new Error("확장을 먼저 설치해 주세요.");
    changeIntent(extension, enabled);
    if (extension.personal && enabled) manualStarts.add(id);
    if (!enabled) { manualStarts.delete(id); revoke(id); }
    errors.delete(id);
    lastLaunch.delete(id);
    syncProfiles();
    if (enabled) tick(true, id);
    return status(extension);
  }

  function runInstaller(step,extension) {
    assertLocalTarget(step.script);
    if (!fsImpl.existsSync(step.script)) throw new Error("설치 스크립트가 없습니다.");
    const powershell = env.SystemRoot
      ? path.join(env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe";
    // A desktop launched from PowerShell 7 can inherit its version-specific
    // module path. Windows PowerShell must discover its own built-in modules.
    const installerEnvironment = extension.personal?moduleEnvironment(extension,""):{ ...environmentFor() };
    for (const key of Object.keys(installerEnvironment)) {
      if (key.toLowerCase() === "psmodulepath") delete installerEnvironment[key];
    }
    return new Promise((resolve, reject) => {
      const child = spawnImpl(powershell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", step.script], {
        cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: installerEnvironment
      });
      let tail = "";
      const collect = chunk => { tail = (tail + String(chunk)).slice(-1600); };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);
      child.once("error", reject);
      child.once("close", code => {
        if (code === 0) resolve();
        else reject(new Error(`${step.label} 실패 (${code ?? "중단"})` + (tail.trim() ? "\n" + tail.trim() : "")));
      });
    });
  }

  function install(id) {
    const extension = get(id);
    if (installs.has(id)) return installs.get(id);
    if (isInstalled(extension, fsImpl)) return Promise.resolve(status(extension));
    if (platform !== "win32" || !extension.installSteps.length) throw new Error("이 환경에서 설치할 수 없는 확장입니다.");
    // A partially installed extension must not start between installer steps.
    changeIntent(extension, false);
    errors.delete(id);
    const job = Promise.resolve().then(async () => {
      try {
        for (const [index, step] of extension.installSteps.entries()) {
          progress.set(id, { label: step.label, step: index + 1, total: extension.installSteps.length });
          onLog(`${extension.displayName} · ${step.label}`);
          await runInstaller(step,extension);
        }
        if (!isInstalled(extension, fsImpl)) throw new Error("설치 파일 일부가 누락되었습니다. 다시 설치해 주세요.");
        onLog(`${extension.displayName} 설치 완료`);
      } catch (error) {
        errors.set(id, error.message);
        throw error;
      } finally {
        progress.delete(id);
        installs.delete(id);
        syncProfiles();
      }
      return status(extension);
    });
    progress.set(id, { label: "설치 준비", step: 0, total: extension.installSteps.length });
    installs.set(id, job);
    return job;
  }

  function guidePath(id) {
    const extension = get(id);
    if (!extension.guide || !fsImpl.existsSync(extension.guide)) throw new Error("설치 안내를 찾을 수 없습니다.");
    assertLocalTarget(extension.guide);
    return extension.guide;
  }

  function tick(force = false, onlyId = null) {
    syncProfiles();
    const modules=discover();
    for (const [id,session] of sessions) {
      const extension=modules.find(module=>module.id===id);
      if (!extension || !canRun(extension) || digest(fsImpl.readFileSync(extension.activation))!==session.grant.activation_hash) revoke(id);
    }
    writeAccess();
    for (const extension of modules) {
      if (onlyId !== null && extension.id !== onlyId || installs.has(extension.id)) continue;
      if (extension.personal) {
        if (!canRun(extension) || sessions.has(extension.id)) continue;
        if (lastLaunch.has(extension.id) && now()-lastLaunch.get(extension.id)<60000) continue;
        lastLaunch.set(extension.id,now());
        try {launchPersonal(extension);errors.delete(extension.id);}
        catch(error){errors.set(extension.id,error.message);onLog(extension.displayName+" · "+error.message);}
        continue;
      }
      if (extension.disabled || !configured(extension) || fsImpl.existsSync(extension.stop)) continue;
      try {
        if (!force && now() - fsImpl.statSync(extension.heartbeat).mtimeMs < 90000) continue;
      } catch {}
      if (!isInstalled(extension, fsImpl)) {
        if (!reportedMissing.has(extension.id)) onLog(`${extension.displayName} 확장 실행 파일이 없습니다.`);
        reportedMissing.add(extension.id);
        continue;
      }
      reportedMissing.delete(extension.id);
      if (lastLaunch.has(extension.id) && now() - lastLaunch.get(extension.id) < 60000) continue;
      lastLaunch.set(extension.id, now());
      const child = spawnImpl(extension.binary, extension.args, {
        cwd: root, windowsHide: true, stdio: "ignore", env: environmentFor()
      });
      child.on("error", () => {});
      child.unref();
    }
  }
  return {
    start() {
      if (timer) return;
      tick(true);
      timer = setIntervalImpl(tick, 10000);
      timer?.unref?.();
    },
    stop() {
      if (timer) clearIntervalImpl(timer);
      timer = null;
      for (const id of [...sessions.keys()]) revoke(id);
      manualStarts.clear();
      if(lastAccess!==null)writeAccess();
    },
    tick,
    list: () => discover().map(status),
    install,
    setEnabled,
    guidePath
  };
}

module.exports = { createExtensionManager, discoverExtensions, installedAsrProfiles };
