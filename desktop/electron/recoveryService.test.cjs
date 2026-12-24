const assert=require('node:assert/strict');
const test=require('node:test');
const {createRecoveryManager}=require('./recoveryService.cjs');
const {createExtensionManager,installedAsrProfiles}=require('./extensions.cjs');
const {createExecutionCoordinator}=require('./executionCoordinator.cjs');
const {createLiveServiceManager}=require('./liveService.cjs');

function recovery(overrides={}) {
  const calls=[];let callback;
  const manager=createRecoveryManager({liveService:{listRecoveryJobs:async()=>({jobs:[{run_id:'a'.repeat(12)}]})},
    startRun:async p=>calls.push(p),setIntervalImpl:cb=>(callback=cb,{unref(){}}),clearIntervalImpl(){},...overrides});
  return {manager,calls,get callback(){return callback;}};
}

test('only recorded recovery jobs start and stopped manager has no effect',async()=>{
  const r=recovery();await r.manager.tick();assert.equal(r.calls.length,0);
  r.manager.start();await r.manager.tick();await new Promise(setImmediate);
  assert.deepEqual(r.calls,[{resume_run_id:'a'.repeat(12)}]);r.manager.stop();await r.callback();assert.equal(r.calls.length,1);
});

test('recovery shares file transcription reservation',async()=>{
  let release;const blocker=new Promise(r=>release=r);const calls=[];
  const execution=createExecutionCoordinator({liveService:{hasActiveRuns:async()=>false,createRun:async p=>calls.push(p)}});
  const file=execution.beginFile(()=>blocker);
  const r=recovery({startRun:p=>execution.startLive(p)});r.manager.start();await new Promise(setImmediate);
  assert.equal(calls.length,0);r.manager.stop();release();await file;
});

test('recovery list arriving after close does not start capture',async()=>{
  let finish;const r=recovery({liveService:{listRecoveryJobs:()=>new Promise(ok=>finish=ok)}});
  r.manager.start();r.manager.stop();finish({jobs:[{run_id:'a'.repeat(12)}]});await new Promise(setImmediate);
  assert.equal(r.calls.length,0);
});

test('a blocked recovery job does not hold up another pending run', async () => {
  const jobs = [{ run_id: 'a'.repeat(12) }, { run_id: 'b'.repeat(12) }];
  const calls = [];
  const r = recovery({
    liveService: { listRecoveryJobs: async () => ({ jobs }) },
    startRun: async ({ resume_run_id }) => {
      calls.push(resume_run_id);
      if (resume_run_id === jobs[0].run_id) throw new Error('Source is already active');
    }
  });
  r.manager.start();
  await new Promise(setImmediate);
  await r.manager.tick();
  assert.deepEqual(calls, jobs.map(job => job.run_id));
  r.manager.stop();
});

test('stop and start discard the old poll and deduplicate the next response', async () => {
  let finish;
  const stale = new Promise(resolve => { finish = resolve; });
  const current = { run_id: 'b'.repeat(12) };
  let polls = 0;
  const r = recovery({
    liveService: { listRecoveryJobs: async () => ++polls === 1 ? stale : { jobs: [current, current] } }
  });
  r.manager.start();
  r.manager.stop();
  r.manager.start();
  finish({ jobs: [{ run_id: 'a'.repeat(12) }] });
  await new Promise(setImmediate);
  assert.deepEqual(r.calls, []);
  await r.manager.tick();
  assert.deepEqual(r.calls, [{ resume_run_id: current.run_id }]);
  r.manager.stop();
});

test('resume calls authenticate and never create a new run or source',async()=>{
  const calls=[];const token='x'.repeat(32);
  const manager=createLiveServiceManager({env:{WEBSUB_MANAGEMENT_TOKEN:token},spawnImpl:()=>{throw new Error('Unexpected test backend spawn');},fetchImpl:async(url,options)=>{
    calls.push({url,options});return {ok:true,text:async()=>url.endsWith('/api/asr')?'{"runtime":"rust","backend":"cohere_nano"}':url.endsWith('/api/recovery/jobs')?'{"jobs":[]}':'[]'};
  }});
  await manager.listRecoveryJobs();await manager.createRun({resume_run_id:'a'.repeat(12)});
  const call=calls.find(c=>c.options.method==='POST');assert.match(call.url,/\/api\/runs\/aaaaaaaaaaaa\/resume$/);
  assert.equal(call.options.headers.Authorization,'Bearer '+token);assert.equal(call.options.body,undefined);
  await assert.rejects(manager.createRun({resume_run_id:'../x'}),/Invalid/);
});

function extension({stopped=false,configured=true,mtime=0,installed=true,present=true,disabled=false}={}) {
  let clock=1000000;const calls=[];
  const manifest={version:1,id:'synthetic-relay',displayName:'Synthetic extension',executable:'target/release/synthetic-relay',
    arguments:['run','--managed'],stateDirectory:'state',configurationFile:'settings.dpapi',stopFile:'stop',
    heartbeatFile:'status.json',asrProfile:'profile.json',disableAutoEnvironment:'SYNTHETIC_DISABLE'};
  const fsImpl={readdirSync:p=>present&&p.endsWith('extensions')?[{name:manifest.id,isDirectory:()=>true}]:[],
    readFileSync:p=>{if(!p.endsWith('extension.json'))throw new Error('Missing manifest');return JSON.stringify(manifest);},
    existsSync:p=>p.endsWith('personalization.json')?false:p.endsWith('stop')?stopped:p.endsWith('settings.dpapi')?configured:p.endsWith('synthetic-relay.exe')?installed:true,
    statSync:()=>({mtimeMs:mtime})};
  const env={SYNTHETIC_DISABLE:disabled?'1':'0'};
  const root='C:\\whisper';
  const manager=createExtensionManager({root,now:()=>clock,fsImpl,env,platform:'win32',
    spawnImpl:(...args)=>(calls.push(args),{on(){},unref(){}}),setIntervalImpl:()=>({unref(){}}),clearIntervalImpl(){}});
  return {manager,calls,profiles:()=>installedAsrProfiles(root,{fsImpl,env,platform:'win32'}),advance:ms=>clock+=ms};
}

test('extension supervisor preserves explicit stop, missing installation and configuration',()=>{
  for(const options of [{stopped:true},{configured:false},{installed:false},{present:false},{disabled:true}]){
    const s=extension(options);s.manager.start();assert.equal(s.calls.length,0);
  }
});

test('app startup delegates one admission to OS lock; stale worker gets bounded retry',()=>{
  const s=extension();s.manager.start();s.manager.tick();assert.equal(s.calls.length,1);
  assert.match(s.calls[0][0],/synthetic-relay\.exe$/);
  assert.equal(s.calls[0][2].windowsHide,true);assert.ok(s.calls[0][1].includes('--managed'));
  s.advance(60001);s.manager.tick();assert.equal(s.calls.length,2);
});

test('fresh worker heartbeat prevents periodic replacement',()=>{
  const s=extension({mtime:999999});s.manager.tick();assert.equal(s.calls.length,0);
});

test('optional ASR profiles are present only when an extension is installed and configured',()=>{
  assert.equal(extension().profiles().length,1);
  for(const options of [{configured:false},{installed:false},{present:false},{stopped:true}]) {
    assert.deepEqual(extension(options).profiles(),[]);
  }
});
