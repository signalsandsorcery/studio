'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const sandbox = require('../release-smoke-sandbox');
const pythonIdentity = require('../release-smoke-python-identity');
const smoke = require('../release-headless-smoke');
const { controls } = require('../release-smoke-native-controls');
const helper = () => ({ schema: 1, relativePath: 'release-smoke/arm64/owned-process-metadata', sha256: 'f'.repeat(64), stageReceiptSha256: '0'.repeat(64) });
const roots = [];
test.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
function temp() { const root = fs.mkdtempSync('/private/tmp/sas-adapter-unit-'); roots.push(root); return root; }
const op = changes => ({ success: true, changes });
const http = changes => ({ success: true, data: op(changes) });
function fixture() {
  const scratch = temp(); const app = path.join(scratch, 'image/Signals & Sorcery.app');
  fs.mkdirSync(path.join(app, 'Contents/MacOS'), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents/MacOS/Signals & Sorcery'), 'fixture, never executed');
  const home = path.join(scratch, 'home'); fs.mkdirSync(home, {mode:0o700});
  const artifact = path.join(scratch, 'fixture.dmg'); fs.writeFileSync(artifact, 'fixture');
  return { scratch, app, artifact, home, report: path.join(scratch, 'report.json'), api: 21843, realHome: '/Users/owned-test-account' };
}
function prepared(args) {
  const s = sandbox.prepare({validateMetadata: helper, ...args}); roots.push(s.runtime, s.control); return s;
}
function ackFor(c) { return { ...c, status: 'ready', packaged: true, pid: 41001, corePid: 41002 }; }
function fakeApp(contract, fault) {
  const calls = []; const projects = new Map(); let active; let next = 0; const jobs = new Map();
  const create = name => {
    const id = `core:${++next}`; active = id;
    const result = { projectId: id, path: `${contract.paths.projects}/${next}.sasproject`, name };
    projects.set(id, { ...result, scenes: [] }); return result;
  };
  async function call(action, params) {
    calls.push({ action, params }); const p = projects.get(active);
    if (fault?.action === action) return fault.reply;
    switch (action) {
      case 'create_project': {
        const result = create(params.name); const id = `job-${next}`; jobs.set(id, result); return http({ jobId: id });
      }
      case 'wait_for_job': return http({ id: params.jobId, status: 'completed', result: op(jobs.get(params.jobId)) });
      case 'scene_create': p.scenes.push({ id: 'scene-1', name: params.name, deck: 'loop-a', bars: params.barLength, timeSignature: '4/4', trackCount: 0, muted: false, kind: 'scene' }); return http({ sceneId: 'scene-1', name: params.name, barLength: params.barLength });
      case 'scene_activate': return http({ activatedId: params.sceneId });
      // The real tool omits bpmStale unless the engine was unreachable (musical-context-tools.ts).
      case 'set_musical_context': p.context = { key: params.key, bpm: params.bpm, timeSignature: '4/4', chordProgression: params.chords, genre: params.genre, sceneId: 'scene-1' }; return http(params);
      case 'get_musical_context': return http(p.context);
      case 'sas_project_notes_write': p.notes = params.body; return http({});
      case 'sas_project_notes_read': return http({ body: p.notes });
      case 'scene_get_all': return http({ scenes: p.scenes });
      case 'project_switch': active = params.projectId; return http({ projectId: active, projectPath: projects.get(active).path });
      case 'project_close': active = undefined; return http({ closed: true, unsaved: false });
      case 'project_open': active = [...projects.values()].find(x => x.path === params.path).projectId; return http({ projectId: active, kind: 'core', outcome: 'switched' });
      default: throw new Error(`Unimplemented mock: ${action}`);
    }
  }
  return { call, calls };
}
const contract = () => ({ nonce: 'a'.repeat(64), paths: { projects: '/private/tmp/owned/projects' } });
test('parse exact candidate CLI, no unknown flags or protected ports', () => {
  const args = ['--app','/private/tmp/a.app','--artifact','/private/tmp/a.dmg','--report','/private/tmp/report.json','--port','21843'];
  assert.equal(smoke.parseArgs(args).port, 21843);
  for (const port of ['9998', '7655', '19100', '17655', '65530', 'NaN', '21843x']) assert.throws(() => smoke.parseArgs([...args.slice(0,-1), port]));
  assert.throws(() => smoke.parseArgs([...args, '--app', '/x']));
});
test('profile contains protected aliases, scratch-only writes, cfprefsd denial and exact loopback ports', () => {
  const p = sandbox.profileFor({ runtime: '/private/tmp/run', realHome: '/Users/person', ports: sandbox.portsFor(21843) });
  for (const text of ['/System/Volumes/Data/Users/person', '/Library/Audio/Plug-Ins', 'com.apple.cfprefsd.agent', 'com.apple.cfprefsd.daemon', '(deny mach-lookup', '(deny file-write*', '(with send-signal SIGKILL)', 'localhost:21843', 'localhost:21862']) assert.ok(p.includes(text), text);
  assert.ok(!p.includes('(allow network')); assert.ok(!p.includes('localhost:*'));
});
test('prepare owns fresh runtime and strips ambient environment without changing bundle', () => {
  const f = fixture(); const s = prepared(f);
  assert.equal(s.env.SAS_ENGINE_IMPL, undefined); assert.equal(s.env.SAS_CORE_BIN, undefined);
  assert.equal(s.env.NODE_OPTIONS, undefined); assert.equal(s.env.SAS_PACKAGED_SMOKE, '1'); assert.equal(s.env.SAS_RELEASE_SMOKE, undefined);
  for (const p of Object.values(s.contract.paths)) assert.ok(sandbox.inside(p, s.runtime));
  assert.equal(fs.readFileSync(s.executable, 'utf8'), 'fixture, never executed');
  assert.equal(s.env.HOME, s.contract.paths.home); assert.equal(s.env.CFFIXED_USER_HOME, s.env.HOME);
  assert.equal(s.env.TMPDIR, s.contract.paths.tmp);
});
test('prepare refuses dirty caller home, stale report, mounted-path escape and symlinked executable', () => {
  let f = fixture(); fs.writeFileSync(path.join(f.home, 'settings'), 'x'); assert.throws(() => prepared(f), /fresh/);
  f = fixture(); fs.writeFileSync(f.report, 'passed'); assert.throws(() => prepared(f), /fresh/);
  f = fixture(); assert.throws(() => prepared({ ...f, app: f.scratch }), /mounted/);
  f = fixture(); const exe = path.join(f.app,'Contents/MacOS/Signals & Sorcery'); fs.unlinkSync(exe); fs.symlinkSync(f.artifact,exe); assert.throws(() => prepared(f), /symlink/);
});
test('ack must prove all isolation values and default Rust without opt-in', () => {
  const s = prepared(fixture()); sandbox.validateAck(ackFor(s.contract), s.contract);
  for (const patch of [{ nonce: 'old' }, { packaged:false }, { engine:{ ...s.contract.engine, selection:'env' } }, { paths:{} }, { ports:{} }, { policy:{} }, { corePid:41001 }]) {
    assert.throws(() => sandbox.validateAck({ ...ackFor(s.contract), ...patch }, s.contract));
  }
});
test('port reservations cover both families and release everything on occupied-port failure; no signals', async () => {
  const listened = [], closed = []; let n = 0;
  function server() {
    const e = new EventEmitter(); e.listen = (opts, cb) => { listened.push(opts); if (++n === 4) e.emit('error', new Error('EADDRINUSE')); else cb(); };
    e.close = cb => { closed.push(e); cb(); }; return e;
  }
  await assert.rejects(sandbox.reservePorts(sandbox.portsFor(21843),server),/occupied/);
  assert.equal(closed.length,3); assert.deepEqual(listened.slice(0,2).map(x=>x.host),['127.0.0.1','::1']);
});
test('strict nested failure cannot become a successful tool operation', () => {
  for (const r of [null, {}, {success:true,data:{success:false}}, {success:false,data:{success:true}}]) assert.throws(()=>smoke.operation(r));
});
test('failed/cancelled jobs fail despite HTTP and wrapper success', async () => {
  for (const status of ['failed','cancelled']) {
    const call = async a => a === 'create_project' ? http({jobId:'j'}) : http({id:'j',status,error:'failed'});
    await assert.rejects(smoke.tool(call,'create_project',{}),/did not complete/);
  }
});
test('completed job unwraps actual OperationResult or executor result, rejects nested errors', async () => {
  for (const result of [op({projectId:'p'}),{ok:true,data:op({projectId:'p'})}]) {
    const call = async a => a === 'create_project' ? http({jobId:'j'}) : http({id:'j',status:'completed',result});
    assert.equal((await smoke.tool(call,'create_project',{})).projectId,'p');
  }
  await assert.rejects(smoke.tool(async a => a === 'create_project' ? http({jobId:'j'}) : http({id:'j',status:'completed',result:{ok:false}}),'create_project',{}),/failed/);
});
test('job polling bounds timeout and never repeats mutation', async () => {
  let clock=0; const actions=[];
  await assert.rejects(smoke.tool(async a => { actions.push(a); return a==='create_project'?http({jobId:'j'}):http({id:'j',status:'running',stillWaiting:true}); },'create_project',{}, {now:()=>clock,pause:async()=>{clock+=10;},timeout:20}),/timeout/);
  assert.equal(actions.filter(x=>x==='create_project').length,1);
});
test('job mismatch and ambiguous terminal payloads fail closed', async () => {
  for (const job of [{id:'other',status:'completed',result:op({})},{id:'j',status:'completed',result:{}},{id:'j',status:'running'}]) {
    await assert.rejects(smoke.tool(async a=>a==='create_project'?http({jobId:'j'}):http(job),'create_project',{}));
  }
});
test('synthetic proof drives actual app tools, state readback, switch and committed close/reopen', async () => {
  const c = contract(); const app = fakeApp(c);
  const result = await smoke.syntheticProof({call:app.call,contract:c,validateProject:p=>p});
  assert.equal(result.before.sceneId,'scene-1');
  assert.equal(app.calls.filter(x=>x.action==='create_project').length,2);
  assert.equal(app.calls.filter(x=>x.action==='project_close').length,2);
  assert.ok(app.calls.some(x=>x.action==='project_open'));
  assert.ok(!app.calls.some(x=>x.action==='project_create_new_engine'));
});
test('S-871 P12 synthetic proof accepts an explicit bpmStale:false as a fresh read', async () => {
  const c = contract(); const app = fakeApp(c);
  const call = async (action, params) => { const r = await app.call(action, params); if (action === 'get_musical_context') r.data.changes = { ...r.data.changes, bpmStale: false }; return r; };
  await smoke.syntheticProof({ call, contract: c, validateProject: p => p });
});
for (const [name,action,reply] of [
  ['outside project','create_project',http({projectId:'p',path:'/Users/live/album.sasproject'})],
  ['legacy project','create_project',http({projectId:'p',path:'/private/tmp/owned/projects/a.sasproj'})],
  ['missing scene','scene_create',http({})],
  ['wrong scene readback','scene_get_all',http({scenes:[]})],
  ['wrong context','get_musical_context',http({bpm:120,key:'C major',genre:'pop'})],
  ['stale bpm fallback','get_musical_context',http({key:'A minor',bpm:96,timeSignature:'4/4',chordProgression:'Am - F - C - G',genre:'house',bpmStale:true})],
  ['scene named only by a displayName','scene_get_all',http({scenes:[{id:'scene-1',displayName:'Synthetic Verse'}]})],
  ['wrong notes','sas_project_notes_read',http({body:'stale'})],
  ['wrong reopened identity','project_switch',http({projectId:'other',projectPath:'bad'})],
  ['unsaved close','project_close',http({closed:true,unsaved:true})],
]) test(`synthetic proof refuses ${name}`,async()=>{
  const c=contract(), app=fakeApp(c,{action,reply});
  await assert.rejects(smoke.syntheticProof({call:app.call,contract:c,validateProject:p=>p}));
});
function runFixture(change={}) {
  const s=prepared(fixture()); const app=fakeApp(s.contract); const events=[]; let receipt;
  const deps={env:{HOME:s.env.HOME,SAS_REQUIRE_ISOLATED_HOME:'1'},platform:'darwin',
    metadata: helper, safetyReview:()=>{},readiness:()=>({appSourceSha256:'a'.repeat(64)}),prepare:()=>s,stage:()=>({core:{commit:'b'.repeat(40)},hostChild:{commit:'c'.repeat(40)}}),
    digest:async()=> 'd'.repeat(64),inventory:async()=> 'e'.repeat(64),
    reserve:async()=>{events.push('reserve');return async()=>events.push('release');},
    launch:()=>{events.push('launch');return {assertIdentity(){events.push('identity');},async stop(){events.push('stop');}};},
    waitAck:async()=>ackFor(s.contract),validateProject:p=>p,
    client:()=>({authenticate:async()=>{events.push('authenticate');},call:app.call,close(){events.push('client-close');}}),
    writeReport:(p,r)=>{events.push('report');receipt=r;},...change};
  return {s,deps,events,get receipt(){return receipt;},options:{app:s.contract.app,artifact:s.artifact,report:s.report,port:21843}};
}
test('orchestrator passes only after full functional workflow and cleanup, binding exact candidate',async()=>{
  const f=runFixture();const r=await smoke.run(f.options,f.deps);
  assert.equal(r.status,'passed');assert.equal(r.coreCommit,'b'.repeat(40));assert.equal(r.artifactSha256,'d'.repeat(64));
  assert.ok(f.events.indexOf('release')<f.events.indexOf('launch'));
  assert.ok(f.events.indexOf('stop')<f.events.indexOf('report'));assert.ok(r.excluded.includes('audio-render'));
});
for(const failure of ['bootstrap','identity','http','cleanup','digest']) test(`orchestrator never passes ${failure} failure`,async()=>{
  const f=runFixture();
  if(failure==='bootstrap')f.deps.waitAck=async()=>{throw new Error('missing bootstrap');};
  if(failure==='identity')f.deps.launch=()=>({assertIdentity(){throw new Error('foreign PID');},async stop(){f.events.push('stop');}});
  if(failure==='http')f.deps.client=()=>({authenticate:async()=>{throw new Error('auth failed');},close(){}});
  if(failure==='cleanup')f.deps.launch=()=>({assertIdentity(){},async stop(){throw new Error('survivor');}});
  if(failure==='digest'){let n=0;f.deps.digest=async()=>String(++n);}
  await assert.rejects(smoke.run(f.options,f.deps));assert.equal(f.receipt.status,'failed');
});
test('pending readiness or engine override prevents even preparing/spawning',async()=>{
  const f=runFixture({readiness:()=>{throw new Error('pending');},prepare:()=>{throw new Error('must not prepare');}});
  await assert.rejects(smoke.run(f.options,f.deps),/pending/);assert.equal(f.receipt,undefined);
  f.deps.env.SAS_ENGINE_IMPL='core-only';await assert.rejects(smoke.run(f.options,f.deps),/overrides/);
});
test('native controls cannot execute without explicit reviewed gate',()=>{
  assert.throws(()=>controls({run(){throw new Error('must not spawn');}}),/parent-reviewed/);
});
test('process parser rejects ambiguity and listener inspection errors fail closed',()=>{
  const rows=sandbox.processTable(()=> '41001 40000 41001 Mon Nov 23 01:02:03 2026 /private/tmp/App\n');
  assert.equal(rows.get(41001).comm,'/private/tmp/App');
  assert.throws(()=>sandbox.processTable(()=> 'malformed'),/parse/);
  assert.deepEqual(sandbox.listenerPids(21843,()=>{throw {status:1,stdout:'',stderr:''};}),[]);
  assert.throws(()=>sandbox.listenerPids(21843,()=>{throw {status:1,stderr:'denied'};}));
});
test('native safety review absent/stale/incomplete fails before any launch',()=>{
  assert.throws(()=>smoke.assertSafetyReview('/app',{},{}),/parent-reviewed/);
  const hash = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const evidence = Buffer.from('{"ownedNativeControl":true}');
  const review={schema:1,kind:'smoke-sandbox-review',status:'passed',appSourceSha256:'s',inventorySha256:'i',osRelease:require('node:os').release(),controls:{}};
  const names=['protected-files','scratch-writes','descendant-inheritance','cfprefsd-mach','loopback-network','electron-owned-preferences','electron-temp-cache'];
  for(const n of names)review.controls[n]={status:'passed',file:`release-evidence/${n}.json`,sha256:hash(evidence)};
  const check=()=>{const bytes=Buffer.from(JSON.stringify(review));smoke.assertSafetyReview('/app',{evidence:{smokeSandbox:{file:'release-evidence/review.json',sha256:hash(bytes)}}},{appSourceSha256:'s',inventorySha256:'i'},p=>p.endsWith('/review.json')?bytes:evidence);};
  check();review.controls['cfprefsd-mach'].status='pending';assert.throws(check,/cfprefsd/);
  review.controls['cfprefsd-mach'].status='passed';review.inventorySha256='old';assert.throws(check,/candidate/);
});
test('review gate prevents reservation and launch even with other readiness supplied',async()=>{
  const f=runFixture({safetyReview:()=>{throw new Error('native controls pending');}});
  await assert.rejects(smoke.run(f.options,f.deps),/native controls pending/);assert.deepEqual(f.events,[]);assert.equal(f.receipt,undefined);
});
// S-871 P12: real-shaped values from the packaged run on Mac A (CLT Python 3.9). ps comm is the Python.app the pinned
// launcher execs in the same pid; the supervisor's sys.executable is the launcher it was started as.
const PY = pythonIdentity.manifest;
function supervisorFixture({inspectionThrows=false, exitAppEarly=false, foreignMcp=false, comm=PY.executable.path, reported=PY.launcher.path, python=()=>PY}={}) {
  const s=prepared(fixture()), pid=41000, appPid=41001, corePid=41002; const rows=new Map();const commands=[];let executable;
  rows.set(pid,{pid,ppid:process.pid,pgid:pid,lstart:'start',comm});
  const child=new EventEmitter();Object.assign(child,{pid,exitCode:null,signalCode:null,stdin:new EventEmitter(),stdio:[null,null,null,new EventEmitter()]});
  const tell=(kind,extra)=>child.stdio[3].emit('data',Buffer.from(JSON.stringify({schema:1,kind,nonce:s.contract.nonce,pid,...extra})+'\n'));
  child.stdin.write=command=>{
    commands.push(command);
    if(command.startsWith('START')){
      rows.set(appPid,{pid:appPid,ppid:pid,pgid:pid,lstart:'start',comm:s.executable});
      rows.set(corePid,{pid:corePid,ppid:exitAppEarly?1:appPid,pgid:pid,lstart:'start',comm:s.contract.engine.executable});
      if(exitAppEarly)rows.delete(appPid);
      tell('started',{appPid});
    }
  };
  child.stdin.end=command=>{commands.push(command);for(const [id,row] of rows)if(row.pgid===pid)rows.delete(id);child.signalCode='SIGKILL';};
  const owner=sandbox.launch(s,{python,spawnProcess:(exe,args,opts)=>{executable={exe,args,opts};queueMicrotask(()=>tell('ready',{pgid:pid,sid:pid,executable:reported}));return child;},
    table:()=>{if(inspectionThrows)throw new Error('inspection failed');return rows;},
    listeners:port=>[port===21850?corePid:port===21870&&foreignMcp?99999:appPid],sleep:async()=>{}});
  return {s,owner,rows,commands,child,get executable(){return executable;}};
}
test('AMEND7 supervisor installed before app exec; persistent group anchor cleans orphan after app exits before discovery',async()=>{
  const f=supervisorFixture({exitAppEarly:true});await f.owner.ready(new AbortController().signal);
  assert.ok(f.rows.has(41002));assert.ok(!f.rows.has(41001));await f.owner.stop();assert.equal(f.rows.size,0);
  assert.equal(f.executable.exe,'/usr/bin/sandbox-exec');assert.equal(f.executable.args[2],PY.launcher.path);assert.equal(f.executable.args[3],'-B');assert.equal(f.executable.opts.stdio[3],'pipe');
  assert.ok(f.commands.at(-1).startsWith('STOP'));
});
test('AMEND7 inspection exception still sends verified private STOP; no SIGSTOP leaves suspended root',async()=>{
  const f=supervisorFixture({inspectionThrows:true});await assert.rejects(f.owner.ready(new AbortController().signal),/inspection/);
  await assert.rejects(f.owner.stop(),/inspection/);assert.equal(f.rows.size,0);assert.ok(f.commands.some(c=>c.startsWith('STOP')));
});
// S-871 P12 (2026-11-26): the packaged run failed 'Supervisor ownership mismatch' because the old check compared ps comm
// with sys.executable as strings, and the CLT shim chain makes them differ. Ownership stays exact, against the pinned chain.
test('S-871 P12 supervisor identity: pinned launcher + pinned Python.app exec path pass, real-shaped', async () => {
  assert.equal(sandbox.supervisorExecutableMatches(PY.executable.path, PY.launcher.path, PY), true);
  const f = supervisorFixture(); await f.owner.ready(new AbortController().signal); await f.owner.stop();
});
for (const [name, comm, reported] of [
  ['the xcrun shim as the exec path', '/usr/bin/python3', PY.launcher.path],
  ['the launcher as the exec path', PY.launcher.path, PY.launcher.path],
  ['a foreign interpreter', '/opt/homebrew/bin/python3', PY.launcher.path],
  ['the shim-chain self-report (CLT usr/bin/python3)', PY.executable.path, '/Library/Developer/CommandLineTools/usr/bin/python3'],
  ['the /usr/bin/python3 self-report', PY.executable.path, '/usr/bin/python3'],
  ['a self-report naming the exec path', PY.executable.path, PY.executable.path],
]) test(`S-871 P12 supervisor identity refuses ${name}`, async () => {
  assert.equal(sandbox.supervisorExecutableMatches(comm, reported, PY), false);
  const f = supervisorFixture({ comm, reported });
  await assert.rejects(f.owner.ready(new AbortController().signal), /Supervisor ownership mismatch/);
  await f.owner.stop(); assert.ok(f.commands.some(c => c.startsWith('STOP')));
});
test('S-871 P12 supervisor identity refuses non-strings and still checks ppid/pgid/sid', async () => {
  for (const [c, r] of [[undefined, PY.launcher.path], [PY.executable.path, undefined], [null, null]]) assert.equal(sandbox.supervisorExecutableMatches(c, r, PY), false);
  const f = supervisorFixture(); f.rows.get(41000).ppid = 1;
  await assert.rejects(f.owner.ready(new AbortController().signal), /Supervisor ownership mismatch/); await f.owner.stop();
});
test('S-871 P12 interpreter drift refuses before any spawn or control-dir write', () => {
  const s = prepared(fixture()); let spawned = false;
  assert.throws(() => sandbox.launch(s, { python: () => { throw new Error('Python launcher hash drift'); }, spawnProcess: () => { spawned = true; } }), /hash drift/);
  assert.equal(spawned, false); assert.ok(!fs.existsSync(path.join(s.control, 'process.log')));
});
test('S-871 P12 default launch verifies the pinned toolchain manifest (no ambient interpreter)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../release-smoke-sandbox.js'), 'utf8');
  assert.ok(src.includes('python = () => pythonToolchain.verify()'));
  assert.ok(!/spawnProcess\('\/usr\/bin\/sandbox-exec', \[[^\]]*'\/usr\/bin\/python3'/.test(src), 'the supervisor is never started through the xcrun shim');
});
test('S-871 P12 profile admits exactly the core control socket and no other Unix socket', () => {
  const ports = sandbox.portsFor(21843); const p = sandbox.profileFor({ runtime: '/private/tmp/run', realHome: '/Users/person', ports });
  const rules = p.match(/\(local unix-socket [^\n]*/g) || [];
  assert.deepEqual(rules, ['(local unix-socket (path-literal "/private/tmp/run/tmp/sas-core/21850.sock")))))']);
  assert.ok(!p.includes('(remote unix-socket')); assert.ok(!/unix-socket \((subpath|prefix|regex)/.test(p));
  const bind = p.slice(p.indexOf('(deny network-inbound network-bind'));
  assert.ok(bind.includes('(local unix-socket'), 'the socket rule sits inside the inbound/bind deny exception');
});
test('AMEND7 no external PID signals on reused leader, MCP listener owner checked',async()=>{
  const f=supervisorFixture({foreignMcp:true});await f.owner.ready(new AbortController().signal);
  assert.throws(()=>f.owner.assertIdentity(ackFor(f.s.contract)),/Port owner/);
  const end=f.child.stdin.end;f.child.stdin.end=c=>{end(c);f.rows.set(41000,{pid:41000,ppid:1,pgid:41000,lstart:'new',comm:'/foreign'});};
  await f.owner.stop();assert.equal(f.rows.get(41000).comm,'/foreign');
});
test('AMEND7 repeated signals are idempotent and cancellation during reservation never spawns',async()=>{
  const f=runFixture();f.deps.reserve=async()=>{process.emit('SIGTERM');process.emit('SIGTERM');return async()=>f.events.push('release');};
  await assert.rejects(smoke.run(f.options,f.deps),/interrupted/);assert.ok(!f.events.includes('launch'));assert.ok(f.events.includes('release'));assert.equal(f.receipt.status,'failed');
  const g=runFixture();g.deps.launch=()=>({assertIdentity(){},async stop(){process.emit('SIGTERM');process.emit('SIGTERM');g.events.push('stop');}});
  await assert.rejects(smoke.run(g.options,g.deps),/interrupted/);assert.ok(g.events.includes('stop'));
});
test('AMEND7 unsafe scratch ancestry, home permissions and symlink paths rejected before use',()=>{
  const f=fixture();fs.chmodSync(f.home,0o755);assert.throws(()=>prepared(f),/privately/);
  fs.chmodSync(f.home,0o700);fs.chmodSync(f.scratch,0o755);assert.throws(()=>prepared(f),/privately/);fs.chmodSync(f.scratch,0o700);
  const link=path.join(temp(),'home');fs.symlinkSync(f.home,link);assert.throws(()=>sandbox.privateAncestors(link),/real directory/);
});
test('agreed mode/direct root/nested layout/exact environment and separate controls',()=>{
  const s=prepared(fixture());assert.match(s.runtime,/^\/private\/tmp\/sas-packaged-smoke-[a-f0-9]{32}$/);assert.match(s.contract.nonce,/^[a-f0-9]{64}$/);
  assert.equal(s.env.SAS_PACKAGED_SMOKE,'1');assert.equal(s.env.SAS_PACKAGED_SMOKE_CONTRACT,s.contractFile);
  assert.equal(s.env.SAS_RELEASE_SMOKE,undefined);assert.equal(s.env.XDG_CACHE_HOME,undefined);assert.equal(s.env.SAS_TEST_DUMMY_DEVICE,undefined);
  assert.equal(s.env.ELECTRON_USER_DATA_PATH,`${s.runtime}/home/Library/Application Support/signals-and-sorcery`);assert.equal(s.env.TMPDIR,`${s.runtime}/tmp`);
  assert.equal(path.dirname(s.profile),s.control);assert.ok(!sandbox.inside(s.control,s.runtime));assert.equal(s.contract.claim.rootWasEmpty,true);
  assert.ok(s.contract.claim.initialDirectories.includes('home/Library/Application Support/signals-and-sorcery/render-cache'));
});
const {authenticatedClient,mac,challengeText,requestText}=require('../release-smoke-http');
function httpFixture({wrongMac=false, replaceSocket=false}={}) {
  const c={nonce:'a'.repeat(64),auth:{key:'b'.repeat(64)},ports:{api:21843,mcp:21870}},ack={pid:41001,corePid:41002};const calls=[];let socket;let reconnects=0;
  class Agent {
    createConnection(){reconnects++;socket=new EventEmitter();return socket;}
    destroy(){socket?.emit('close');}
  }
  const request=(opts,callback)=>{
    assert.equal(opts.host,'127.0.0.1');assert.equal(opts.port,21843);
    const req=new EventEmitter();req.destroy=()=>{};
    req.end=body=>queueMicrotask(()=>{
      try {
        if(!socket||replaceSocket&&calls.length)opts.agent.createConnection();
        req.emit('socket',socket);calls.push({opts,body});
        const res=new EventEmitter();res.statusCode=200;res.setEncoding=()=>{};res.destroy=()=>{};
        let reply;
        if(opts.path.endsWith('/auth')){
          const input=JSON.parse(body);reply={mac:wrongMac?'0'.repeat(64):mac(c.auth.key,challengeText(c,ack,input.challenge))};
        }else{
          assert.equal(opts.headers['x-sas-smoke-mac'],mac(c.auth.key,requestText(c.nonce,Number(opts.headers['x-sas-smoke-seq']),body)));reply=http({ok:true});
        }
        callback(res);res.emit('data',JSON.stringify(reply));res.emit('end');
      }catch(e){req.emit('error',e);}
    });return req;
  };
  const client=authenticatedClient(c,ack,new AbortController().signal,{Agent,request,randomBytes:()=>Buffer.alloc(32,1)});
  return {client,calls,get socket(){return socket;},get reconnects(){return reconnects;}};
}
test('AMEND7 mutation requires MAC-authenticated persistent TCP socket and monotonically sequenced requests',async()=>{
  const f=httpFixture();await assert.rejects(f.client.call('create_project',{}),/authenticated/);
  await f.client.authenticate();await f.client.call('create_project',{});await f.client.call('scene_create',{});
  assert.equal(f.reconnects,1);assert.deepEqual(f.calls.slice(1).map(x=>x.opts.headers['x-sas-smoke-seq']),['1','2']);f.client.close();
});
test('AMEND7 wrong MAC, peer replacement, closed socket never trigger mutation retry',async()=>{
  let f=httpFixture({wrongMac:true});await assert.rejects(f.client.authenticate(),/authentication/);assert.equal(f.calls.length,1);f.client.close();
  f=httpFixture({replaceSocket:true});await f.client.authenticate();await assert.rejects(f.client.call('create_project',{}),/reconnect/);assert.equal(f.calls.length,1);f.client.close();
  f=httpFixture();await f.client.authenticate();f.socket.emit('close');await assert.rejects(f.client.call('create_project',{}),/authenticated/);assert.equal(f.calls.length,1);f.client.close();
});
test('AMEND7 Mach helper has confined-positive identical code and prelookup witness requirement',()=>{
  const {machLookupSource}=require('../release-smoke-native-controls');const code=machLookupSource();
  assert.ok(code.indexOf("marker.write('prelookup-ready")<code.indexOf('r=f('));assert.ok(code.includes("sys.argv[1]=='control'"));
  const source=fs.readFileSync(path.join(__dirname,'../release-smoke-native-controls.js'),'utf8');assert.ok(source.includes("['confined-positive-helper', true, 'control', 0]"));assert.ok(source.includes('(!witness || prelookupWitness)'));
});
test('network fixture and helper are gated, exact-port localhost profile retains every allowed port',()=>{
  const {networkControls}=require('../release-smoke-network-controls');assert.throws(()=>networkControls({run(){assert.fail('no spawn');}}),/parent-reviewed/);
  const p=sandbox.profileFor({runtime:'/private/tmp/runtime',realHome:'/Users/person',ports:sandbox.portsFor(21843)});
  const ports=Object.values(require('../live-electron/core-proof-plan').portsToCheck(sandbox.portsFor(21843)));
  assert.deepEqual([...p.matchAll(/remote ip "localhost:(\d+)"/g)].map(m=>Number(m[1])),ports);
  assert.deepEqual([...p.matchAll(/local ip "localhost:(\d+)"/g)].map(m=>Number(m[1])),ports);
  assert.ok(!p.includes('localhost:*'));assert.ok(!p.includes('localhost:21844'));
});
test('Mach SIGKILL without prelookup marker is never counted as denial evidence',()=>{
  let root;
  assert.throws(()=>controls({reviewed:true,platform:'darwin',run:(cmd,args,opts)=>{
    root=path.dirname(opts.cwd);
    return {status:cmd==='/usr/bin/sandbox-exec'?null:0,signal:cmd==='/usr/bin/sandbox-exec'?'SIGKILL':null,stderr:''};
  }}),/Native control failure/);
  roots.push(root);const report=JSON.parse(fs.readFileSync(path.join(root,'results.json')));
  const denied=report.results.filter(r=>r.name.startsWith('denied-lookup'));
  assert.equal(denied.length,2);for(const row of denied){assert.equal(row.prelookupWitness,false);assert.equal(row.passed,false);}
});
test('network helper preserves compile failure as failed raw evidence without a real process or socket',()=>{
  const {networkControls}=require('../release-smoke-network-controls');let root;
  assert.throws(()=>networkControls({reviewed:true,platform:'darwin',run:(cmd,args,opts)=>{
    assert.equal(cmd,'/usr/bin/python3');assert.equal(args[1],'supervise');root=path.dirname(opts.cwd);
    assert.equal(opts.env.PYTHONDONTWRITEBYTECODE,'1');return {status:65,signal:null,stdout:'',stderr:'profile compile failure'};
  }}),/Network control failure/);
  roots.push(root);const report=JSON.parse(fs.readFileSync(path.join(root,'results.json')));
  assert.equal(report.status,'failed');assert.equal(report.exitCode,65);assert.match(report.profileSha256,/^[a-f0-9]{64}$/);
});
test('private ancestry rejects a different uid and control artifacts never enter initialized app root',()=>{
  const f=fixture();assert.throws(()=>sandbox.privateAncestors(f.home,process.getuid()+1),/privately/);
  const s=prepared(f);const children=fs.readdirSync(s.runtime).sort();assert.deepEqual(children,['home','tmp']);
  for(const name of ['bootstrap-contract.json','supervisor.py','confinement.sb'])assert.ok(fs.existsSync(path.join(s.control,name)));
});

const {proofSession}=require('../release-smoke-proof-session');
test('pure app proof session authenticates server and binds exact socket/body/sequence',()=>{
  const c={nonce:'a'.repeat(64),auth:{key:'b'.repeat(64)},ports:{mcp:21870}},ack={pid:41001,corePid:41002};
  const s=proofSession({validatedSmoke:true,nonce:c.nonce,key:c.auth.key,...ack,mcpPort:21870});
  const socket=new EventEmitter(),challenge='c'.repeat(64);
  assert.equal(s.challenge(socket,{nonce:c.nonce,challenge}).mac,mac(c.auth.key,challengeText(c,ack,challenge)));
  const body=Buffer.from(JSON.stringify({action:'create_project',params:{name:'synthetic'}}));
  const headers={'x-sas-smoke-seq':'1','x-sas-smoke-mac':mac(c.auth.key,requestText(c.nonce,1,body))};
  s.authorize(socket,headers,body);assert.throws(()=>s.authorize(socket,headers,body),/sequence/);
});
test('proof session cannot be constructed in ordinary mode, switched sockets or resumed after close',()=>{
  const args={validatedSmoke:true,nonce:'a'.repeat(64),key:'b'.repeat(64),pid:41001,corePid:41002,mcpPort:21870};
  assert.throws(()=>proofSession({...args,validatedSmoke:false}),/Validated/);
  for(const change of ['close','replace','body','core-restart']){
    const s=proofSession(args),socket=new EventEmitter();s.challenge(socket,{nonce:args.nonce,challenge:'c'.repeat(64)});
    const body=Buffer.from('{}'),headers={'x-sas-smoke-seq':'1','x-sas-smoke-mac':mac(args.key,requestText(args.nonce,1,body))};
    if(change==='close')socket.emit('close');if(change==='core-restart')s.revoke();
    assert.throws(()=>s.authorize(change==='replace'?new EventEmitter():socket,headers,change==='body'?Buffer.from('{"wrong":true}'):body));
    assert.throws(()=>s.challenge(new EventEmitter(),{nonce:args.nonce,challenge:'d'.repeat(64)}));
  }
});

test('strict app-exit channel terminally fails adapter before bootstrap ack wait',async()=>{
  const f=supervisorFixture();await f.owner.ready(new AbortController().signal);
  f.child.stdio[3].emit('data',Buffer.from(JSON.stringify({schema:1,kind:'app-exit',nonce:f.s.contract.nonce,pid:41000,appPid:41001,returnCode:-9,exitCode:null,signalNumber:9})+'\n'));
  assert.throws(()=>f.owner.assertRunning(),/returnCode=-9/);
  await assert.rejects(smoke.waitAck(f.s,new AbortController().signal,f.owner,{read:()=>{throw Error('must not read acknowledgement');}}),/returnCode=-9/);
  await f.owner.stop();assert.equal(f.rows.size,0);
});

// Join-v3 mocks: no helper executable, native process, or network is invoked.
test('join-v3 emits artifact-validated helper and requires exact ack echo', () => {
  let observed;
  const f = fixture();
  const s = prepared({...f, validateMetadata: (...args) => { observed = args; return helper(); }});
  assert.deepEqual(observed, [path.resolve(__dirname, '../..'), path.join(f.app, 'Contents/Resources'), true]);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.contractFile)).metadataHelper, helper());
  sandbox.validateAck(ackFor(s.contract), s.contract);
  for (const key of ['sha256', 'stageReceiptSha256', 'relativePath']) {
    const ack = ackFor(s.contract); ack.metadataHelper = {...helper(), [key]: 'bad'};
    assert.throws(() => sandbox.validateAck(ack, s.contract));
  }
  const ack = ackFor(s.contract); delete ack.metadataHelper;
  assert.throws(() => sandbox.validateAck(ack, s.contract));
});
test('join-v3 refuses unvalidated artifact before runtime creation or launch', async () => {
  const f = fixture();
  assert.throws(() => prepared({...f, validateMetadata: () => { throw Error('stale signed helper'); }}), /stale signed helper/);
  const g = runFixture({metadata: () => { throw Error('stale signed helper'); }});
  await assert.rejects(smoke.run(g.options, g.deps), /stale signed helper/);
  assert.deepEqual(g.events, []);
});
test('join-v3 binds helper to receipt and refuses post-proof drift', async () => {
  const f = runFixture(); const receipt = await smoke.run(f.options, f.deps);
  assert.deepEqual(receipt.metadataHelper, helper());
  const g = runFixture(); let calls = 0;
  g.deps.metadata = () => ({...helper(), sha256: ++calls === 1 ? helper().sha256 : '1'.repeat(64)});
  await assert.rejects(smoke.run(g.options, g.deps), /helper changed/);
  assert.equal(g.receipt.status, 'failed'); assert.ok(g.events.includes('stop'));
});
test('join-v3 strict descriptor rejects absent, old, extra and arbitrary helper fields', () => {
  const {descriptor} = require('../release-smoke-helper-descriptor');
  for (const value of [undefined, {}, {...helper(), schema:2}, {...helper(), executable:'/tmp/helper'},
    {...helper(), relativePath:'../helper'}, {...helper(), sha256:'A'.repeat(64)},
    {...helper(), stageReceiptSha256:'a'.repeat(63)}, {...helper(), sha256:['a'.repeat(64)]}]) assert.throws(() => descriptor(value));
  assert.deepEqual(descriptor(helper()), helper());
});
