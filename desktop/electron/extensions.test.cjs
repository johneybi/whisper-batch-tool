const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createExtensionManager, installedAsrProfiles } = require("./extensions.cjs");

function fixture({ blocked = false, failFirst = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "extension-ui-"));
  const directory = path.join(root, "services", "extensions", "test-relay");
  const state = path.join(root, "services", "state");
  const binary = path.join(directory, "target", "release", "test-relay.exe");
  const required = path.join(directory, "runtime", "model");
  const registryPath = path.join(root, "services", "live-engine", "data", "asr-extension-profiles.json");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, "extension.json"), JSON.stringify({
    version: 1, id: "test-relay", displayName: "Synthetic relay",
    executable: "target/release/test-relay", arguments: ["run", "--managed"],
    stateDirectory: "../../state", configurationFile: "settings.dpapi",
    activationFile: "desktop-enabled", stopFile: "stop", heartbeatFile: "status.json",
    asrProfile: "profile.json", requiredFiles: ["runtime/model"],
    installSteps: [{ label: "Runtime", script: "prepare.ps1" }, { label: "Build", script: "build.ps1" }],
    guide: "README.md"
  }));
  for (const file of ["prepare.ps1", "build.ps1", "profile.json", "README.md"]) {
    fs.writeFileSync(path.join(directory, file), "");
  }
  let fail = failFirst;
  let clock = 0;
  const calls = [];
  const env = { WHISPER_EXTENSIONS_DISABLE_AUTO: blocked ? "1" : "0", PSModulePath: "synthetic-pwsh7-modules" };
  const manager = createExtensionManager({
    root, env, platform: "win32", registryPath, now: () => clock,
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.unref = () => {};
      if (args.includes("-File")) {
        assert.equal(options.env.PSModulePath, undefined);
        assert.equal(options.env.WHISPER_EXTENSIONS_DISABLE_AUTO, env.WHISPER_EXTENSIONS_DISABLE_AUTO);
        assert.equal(fs.existsSync(path.join(state, "stop")), true);
        queueMicrotask(() => {
          if (fail) {
            fail = false;
            child.emit("close", 1);
            return;
          }
          if (args.at(-1).endsWith("prepare.ps1")) {
            fs.mkdirSync(path.dirname(required), { recursive: true });
            fs.writeFileSync(required, "");
          } else {
            fs.mkdirSync(path.dirname(binary), { recursive: true });
            fs.writeFileSync(binary, "");
          }
          child.emit("close", 0);
        });
      }
      return child;
    }
  });
  return {
    manager, calls, root, state, binary, required, env, registryPath,
    advance: () => { clock += 61000; },
    status: () => manager.list()[0]
  };
}

test("install steps are deduplicated and installation does not activate a relay", async () => {
  const f = fixture();
  assert.equal(f.status().installed, false);
  assert.equal(f.status().installable, true);
  const first = f.manager.install("test-relay");
  assert.equal(f.manager.install("test-relay"), first);
  assert.equal(f.status().installing, true);
  assert.throws(() => f.manager.setEnabled("test-relay", true), /설치가 끝난/);
  const installed = await first;
  assert.equal(installed.installed, true);
  assert.equal(installed.enabled, false);
  assert.equal(installed.installing, false);
  assert.equal(f.calls.length, 2);
  assert.ok(f.calls.every(call => call.args.includes("-File")));
  assert.ok(fs.existsSync(path.join(f.state, "stop")));
  assert.equal(JSON.parse(fs.readFileSync(f.registryPath, "utf8")).length, 1);
  assert.throws(() => f.manager.install("../state"), /찾을 수 없습니다/);
});

test("activation persists before configuration and disabling stops an enabled relay", async () => {
  const f = fixture();
  await f.manager.install("test-relay");
  let status = f.manager.setEnabled("test-relay", true);
  assert.equal(status.enabled, true);
  assert.equal(status.configured, false);
  assert.equal(f.calls.length, 2);
  fs.writeFileSync(path.join(f.state, "settings.dpapi"), "synthetic");
  f.manager.tick();
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2].command, f.binary);
  assert.equal(f.status().configured, true);
  assert.equal(installedAsrProfiles(f.root, { env: f.env, platform: "win32" }).length, 1);
  status = f.manager.setEnabled("test-relay", false);
  assert.equal(status.enabled, false);
  assert.ok(fs.existsSync(path.join(f.state, "stop")));
  assert.equal(fs.existsSync(path.join(f.state, "settings.dpapi")), true);
  assert.equal(installedAsrProfiles(f.root, { env: f.env, platform: "win32" }).length, 0);
  f.advance();
  f.manager.tick();
  assert.equal(f.calls.length, 3);
});

test("failed installation can be retried and isolated mode blocks execution after activation", async () => {
  const f = fixture({ blocked: true, failFirst: true });
  await assert.rejects(f.manager.install("test-relay"), /Runtime 실패/);
  assert.equal(f.status().installed, false);
  assert.ok(f.status().error);
  assert.ok(fs.existsSync(path.join(f.state, "stop")));
  await f.manager.install("test-relay");
  fs.writeFileSync(path.join(f.state, "settings.dpapi"), "synthetic");
  const status = f.manager.setEnabled("test-relay", true);
  assert.equal(status.enabled, true);
  assert.equal(status.autoBlocked, true);
  assert.equal(status.error, "");
  f.manager.tick(true);
  assert.equal(f.calls.length, 3);
  assert.equal(f.status().recentHeartbeat, false);
});

test("personalization modules require explicit grants, receive scoped API tokens, and revoke access on disable", () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"personalization-ui-"));
  const moduleRoot=path.join(root,"services","personalizations","my-notes");
  fs.mkdirSync(moduleRoot,{recursive:true});
  const manifestPath=path.join(moduleRoot,"personalization.json");
  const manifest={
    version:1,apiVersion:1,id:"my-notes",displayName:"My notes",
    entrypoint:{type:"node",path:"index.cjs"},permissions:["transcripts.public.read"]
  };
  fs.writeFileSync(manifestPath,JSON.stringify(manifest));
  fs.writeFileSync(path.join(moduleRoot,"index.cjs"),"");
  const accessPath=path.join(root,"services","live-engine","data","personalization-access.json");
  const endpointPath=path.join(root,"services","live-engine","data","native-relay-endpoint.json");
  const calls=[];
  const manager=createExtensionManager({
    root,platform:"win32",accessPath,endpointPath,nodeExecutable:"test-node.exe",
    env:{WHISPER_EXTENSIONS_DISABLE_AUTO:"1"},
    environmentFor:()=>({PATH:"test-path",WEBSUB_MANAGEMENT_TOKEN:"do-not-forward",API_KEY:"do-not-forward"}),
    spawnImpl(command,args,options){
      const child=new EventEmitter();
      child.unref=()=>{};
      child.kill=()=>{child.killed=true;child.emit("exit");};
      calls.push({command,args,options,child});
      return child;
    }
  });
  assert.equal(manager.list()[0].installed,true);
  assert.equal(manager.list()[0].enabled,false);
  manager.tick(true);
  assert.equal(calls.length,0);
  const first=manager.setEnabled("my-notes",true);
  assert.equal(first.enabled,true);
  assert.equal(first.autoBlocked,false);
  assert.equal(calls.length,1);
  assert.equal(calls[0].command,"test-node.exe");
  assert.equal(calls[0].args[0],path.join(moduleRoot,"index.cjs"));
  const launched=calls[0].options.env;
  assert.equal(launched.PERSONALIZATION_ENDPOINT_FILE,endpointPath);
  assert.equal(launched.PERSONALIZATION_MODULE_ID,"my-notes");
  assert.equal(launched.WEBSUB_MANAGEMENT_TOKEN,undefined);
  assert.equal(launched.API_KEY,undefined);
  const grants=()=>JSON.parse(fs.readFileSync(accessPath,"utf8")).grants;
  assert.equal(grants()[0].token_hash,createHash("sha256").update(launched.PERSONALIZATION_API_TOKEN).digest("hex"));
  assert.deepEqual(grants()[0].scopes,["transcripts.public.read"]);
  manager.tick(true);
  assert.equal(calls.length,1);
  fs.writeFileSync(manifestPath,JSON.stringify({...manifest,permissions:["transcripts.public.read","transcripts.private.read"]}));
  manager.tick();
  assert.equal(manager.list()[0].reapproval,true);
  assert.equal(grants().length,0);
  assert.equal(calls[0].child.killed,true);
  manager.setEnabled("my-notes",true);
  assert.equal(calls.length,2);
  assert.deepEqual(grants()[0].scopes,["transcripts.private.read","transcripts.public.read"]);
  manager.setEnabled("my-notes",false);
  assert.equal(grants().length,0);
  assert.equal(calls[1].child.killed,true);
  manager.stop();
});
