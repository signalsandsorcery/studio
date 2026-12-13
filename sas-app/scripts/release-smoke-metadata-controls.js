'use strict';
// SOURCE REVIEW ONLY until exact source pins AND compiled helper receive parent authorization.
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const cp = require('node:child_process');
const {profileFor, portsFor} = require('./release-smoke-policy');
const {protocol} = require('./release-smoke-supervisor-protocol');
const {observer, query} = require('./release-smoke-electron-observer');
const audit = require('./release-smoke-metadata-audit');
const pythonToolchain = require('./release-smoke-python-identity');
const check = (ok, why) => { if (!ok) throw Error(why); };
const digest = b => crypto.createHash('sha256').update(b).digest('hex');
const pause = ms => new Promise(r => setTimeout(r,ms));
const CASES = ['parent-pid','child-pid','owned-group','listener-21843','listener-21870','invalid-pid','absent-listener-21843','absent-listener-21870'];
const SOURCES = [
 'scripts/release-smoke-metadata-controls.js','scripts/release-smoke-metadata-worker.py',
 'scripts/release-smoke-metadata-audit.js','scripts/release-smoke-policy.js',
 'scripts/release-smoke-python-identity.js','scripts/release-smoke-python-identity.json',
 'scripts/live-electron/core-proof-plan.js','scripts/release-smoke-supervisor.py',
 'scripts/release-smoke-supervisor-protocol.js','scripts/release-smoke-electron-observer.js',
 'native/owned-process-metadata/owned-process-metadata.c',
];
function validateResult(r, appPid, group, helper, mapping) {
 const pythonIdentity=pythonToolchain.definition(mapping);
 check(r && r.schema === 1 && !r.error && r.parent === appPid && r.group === group && r.childExit === 0 && r.helper === helper && r.uid === process.getuid(), 'Worker did not complete');
 check(Number.isSafeInteger(r.child) && r.child > 1 && r.child !== appPid && r.child !== group, 'Child PID invalid');
 check(r.childReady?.pid === r.child && r.childReady.pgid === group && JSON.stringify(r.childReady.ports) === '[21843,21870]', 'Missing child-listener witness');
 check(Array.isArray(r.runs) && JSON.stringify(r.runs.map(x=>x.label)) === JSON.stringify(CASES), 'Incomplete/reordered controls');
 const by = label => { const row=r.runs.find(x=>x.label===label); check(row,'Missing '+label); return row; };
 check(r.python===pythonIdentity.launcher.path&&r.pythonIdentitySha256==='c77cfb3bd8e5cb42545b1fad882b95bb6d4ae0f13d10197f51bd206935ccb7a7','Worker Python launcher/manifest mismatch');
 const expected={parent:appPid,group,helper,uid:r.uid,python:pythonIdentity.executable.path};
 const parent=audit.inspect(by('parent-pid'),{...expected,operation:'pid',target:appPid})[0];
 const child=audit.inspect(by('child-pid'),{...expected,operation:'pid',target:r.child})[0];
 check(parent.executable === pythonIdentity.executable.path && parent.ppid === group && child.ppid === appPid && child.executable === pythonIdentity.executable.path, 'Owned lineage mismatch');
 const rows=audit.inspect(by('owned-group'),{...expected,operation:'owned-group'});
 check(rows.length === 3 && rows.some(x=>audit.exact(x,parent)) && rows.some(x=>audit.exact(x,child)) && rows.some(x=>x.pid===group && x.executable===pythonIdentity.executable.path), 'Unexpected/missing owned group member');
 audit.listeners(by('listener-21843'),r.child); audit.listeners(by('listener-21870'),r.child);
 const invalid=by('invalid-pid');
 check(invalid.status===2 && !invalid.signal && !invalid.timedOut && invalid.stdout==='' && invalid.stderr==='INVALID_ARGUMENT\n', 'Invalid PID not explicitly refused');
 for (const port of [21843,21870]) audit.absentListener(by('absent-listener-'+port),r.childExitWitness,r.child,appPid);
 return {cases:8,passed:8};
}
function validateWitnesses(r, appPid, read) {
 const exit=read('child-exited');
 // Validate independently persisted exit witness, not just a field in worker-result.
 for(const port of [21843,21870]) {
  const label='absent-listener-'+port;
  audit.absentListener(r.runs.find(x=>x.label===label),exit,r.child,appPid);
 }
 check(JSON.stringify(exit)===JSON.stringify(r.childExitWitness),'Exit witness/result mismatch');
 for(const name of ['child',...CASES]) {
  const marker=read('before-'+name);
  check(marker.parent===appPid&&(name==='child'||marker.label===name),'Missing preoperation witness');
  if(name.startsWith('absent-listener-')) check(JSON.stringify(marker.childExitWitness)===JSON.stringify(exit),'Absent query lacked exit witness');
 }
}
// Every synchronous ps invocation receives only the remaining current-phase budget.
function deadlineQuery(getDeadline, {now=()=>performance.now(), exec=cp.execFileSync, rows=query}={}) {
 return (kind,id)=>{
  const result=rows(kind,id,(exe,args,options)=>{
   const remaining=Math.floor(getDeadline()-now());check(remaining>=1,'Process inspection deadline');
   return exec(exe,args,{...options,timeout:Math.min(options.timeout,remaining),killSignal:'SIGKILL'});
  });
  check(now()<getDeadline(),'Process inspection deadline');return result;
 };
}
async function verifyCleanup({closed,gone,knownPids,queryPid,deadline,now=()=>performance.now(),wait=pause}) {
 const remaining=()=>{const left=deadline-now();check(left>0,'Cleanup verification deadline');return left;};
 while(!closed()){await wait(Math.min(50,remaining()));}
 remaining();
 for(let round=0;round<2;round++){
  remaining();gone();remaining();
  for(const pid of knownPids){remaining();check(queryPid(pid).length===0,'Known PID remains/reused');remaining();}
  if(!round){check(remaining()>100,'Cleanup verification deadline');await wait(100);remaining();}
 }
 remaining();
}
async function observeOperation({deadline,step,now=()=>performance.now(),wait=pause}) {
 const remaining=()=>{const left=deadline-now();check(left>0,'Control operation deadline');return left;};
 for(;;){
  remaining();
  const result=step(); // includes budget/query/result/witness validation; no late success accepted
  remaining();
  if(result!==undefined)return result;
  await wait(Math.min(50,remaining()));
 }
}
async function run(args) {
 const [gate,id,helperHash,manifestHash] = args;
 check(args.length===4 && gate==='--parent-reviewed-metadata-controls' && /^[a-f0-9]{32}$/.test(id||'') && [helperHash,manifestHash].every(x=>/^[a-f0-9]{64}$/.test(x||'')), 'Exact parent-reviewed metadata control arguments required');
 check(process.platform==='darwin','macOS only');
 const root=`/private/tmp/sas-metadata-controls-${id}`, runtime=root+'/runtime', helper=runtime+'/owned-process-metadata';
 for(const p of [root,runtime]) {const s=fs.lstatSync(p);check(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===process.getuid()&&(s.mode&0o7777)===0o700&&fs.realpathSync(p)===p,'Unsafe owned control directory');}
 check(JSON.stringify(fs.readdirSync(runtime))==='["owned-process-metadata"]','Runtime must contain only reviewed helper');
 const h=fs.lstatSync(helper);check(h.isFile()&&!h.isSymbolicLink()&&h.nlink===1&&h.uid===process.getuid()&&(h.mode&0o7777)===0o755&&h.size>0&&h.size<=1048576,'Unsafe helper');
 const manifestPath=root+'/source-manifest.json', ms=fs.lstatSync(manifestPath);
 check(ms.isFile()&&!ms.isSymbolicLink()&&ms.nlink===1&&ms.uid===process.getuid()&&ms.size<=65536&&fs.realpathSync(manifestPath)===manifestPath,'Unsafe source manifest');
 const manifestBytes=fs.readFileSync(manifestPath);check(digest(manifestBytes)===manifestHash,'Unreviewed source manifest');
 const pins=JSON.parse(manifestBytes);check(JSON.stringify(Object.keys(pins).sort())===JSON.stringify(SOURCES.slice().sort()),'Source pin inventory');
 const appRoot=path.resolve(__dirname,'..');
 const pythonIdentity=pythonToolchain.definition(pythonToolchain.manifest);
 const verify=()=>{for(const name of SOURCES)check(digest(fs.readFileSync(path.join(appRoot,name)))===pins[name],'Source changed: '+name);check(digest(fs.readFileSync(helper))===helperHash,'Helper changed');pythonToolchain.verify(pythonIdentity);};
 verify();
 const samples=[];
 function budget(){
  let allocated=0;
  function walk(p){const s=fs.lstatSync(p);check(!s.isSymbolicLink(),'Unexpected scratch symlink');allocated+=s.blocks*512;if(s.isDirectory())for(const n of fs.readdirSync(p))walk(path.join(p,n));else check(s.isFile(),'Unexpected scratch object');}
  walk(root);const stat=fs.statfsSync(root),free=stat.bavail*stat.bsize;samples.push({allocated,free});
  check(allocated<=32*1024**2&&free>=12*1024**3,'Control disk budget/floor');
 }
 budget();
 for(const name of ['home','tmp'])fs.mkdirSync(runtime+'/'+name,{mode:0o700});
 for(const [from,to] of [['release-smoke-supervisor.py','supervisor.py'],['release-smoke-metadata-worker.py','worker.py'],['release-smoke-python-identity.json','python-identity.json']])fs.writeFileSync(runtime+'/'+to,fs.readFileSync(path.join(__dirname,from)),{flag:'wx',mode:0o400});
 const profile=profileFor({runtime,realHome:require('node:os').userInfo().homedir,ports:portsFor(21843)});
 fs.writeFileSync(root+'/confined.sb',profile,{flag:'wx',mode:0o400});
 const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'C',HOME:runtime+'/home',CFFIXED_USER_HOME:runtime+'/home',TMPDIR:runtime+'/tmp',PYTHONDONTWRITEBYTECODE:'1',SAS_REQUIRE_ISOLATED_HOME:'1'};
 const nonce=crypto.randomBytes(32).toString('hex');
 // S-871 P12: the supervisor starts as in release-smoke-sandbox.launch (pinned launcher, -B); the worker stands in for the app.
 const argv=['-f',root+'/confined.sb',pythonIdentity.launcher.path,'-B',runtime+'/supervisor.py',nonce,'/usr/bin/python3',runtime+'/worker.py','parent',root];
 const operationStarted=performance.now(),operationDeadline=operationStarted+20000;
 let queryDeadline=operationDeadline;
 const scopedQuery=deadlineQuery(()=>queryDeadline);
 const fd=fs.openSync(runtime+'/process.log','wx',0o600);let child;
 try{child=cp.spawn('/usr/bin/sandbox-exec',argv,{env,cwd:runtime,detached:true,stdio:['pipe',fd,fd,'pipe']});}finally{fs.closeSync(fd);}
 const channel=protocol(nonce,child.pid),watch=observer({supervisorPid:child.pid,parentPid:process.pid,queryProcesses:scopedQuery});
 let buffer='',closed=false,exit,problem,appPid,stopped=false,result,passed,cleanup=false,cleanupElapsedMs,operationElapsedMs;
 const seen=new Set([child.pid]);
 const stop=()=>{if(stopped)return;stopped=true;if(!child.stdin.destroyed)child.stdin.end(`STOP ${nonce}\n`);};
 const cancel=()=>{problem=problem||Error('Cancelled');stop();};
 child.on('error',e=>{problem=e;});child.stdin.on('error',e=>{problem=problem||e;});
 child.on('close',(code,signal)=>{closed=true;exit={code,signal};});
 child.stdio[3].on('data',b=>{try{buffer+=b;check(buffer.length<=16384,'Channel limit');while(buffer.includes('\n')){const i=buffer.indexOf('\n'),m=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1);channel.accept(m);if(m.kind==='ready'){check(watch.anchor().command===pythonIdentity.executable.path,'Supervisor Python executable mismatch');if(!stopped){check(performance.now()<operationDeadline,'Control operation deadline');child.stdin.write(`START ${nonce}\n`);}}if(m.kind==='started'){appPid=m.appPid;seen.add(appPid);}}}catch(e){problem=e;stop();}});
 for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.on(sig,cancel);
 try{
  const accepted=await observeOperation({deadline:operationDeadline,step:()=>{
   if(problem)throw problem;check(!closed,'Supervisor exited before control result');budget();
   for(const row of scopedQuery('-g',child.pid)){check(row.pgid===child.pid,'Foreign group observation');seen.add(row.pid);}
   if(channel.appExit){
    check(performance.now()<operationDeadline,'Control operation deadline');
    check(channel.appExit.returnCode===0,'Worker exited without positive completion');
    result=JSON.parse(fs.readFileSync(runtime+'/worker-result.json','utf8'));seen.add(result.child);
    const accepted=validateResult(result,appPid,child.pid,helper,pythonIdentity);
    validateWitnesses(result,appPid,name=>JSON.parse(fs.readFileSync(runtime+'/'+name+'.json','utf8')));
    return accepted;
   }
  }});
  check(performance.now()<operationDeadline,'Control operation deadline');passed=accepted;
 }catch(e){problem=problem||e;}
 finally{
  operationElapsedMs=performance.now()-operationStarted;
  queryDeadline=performance.now()+5000;stop();
  try{await verifyCleanup({closed:()=>closed,gone:()=>watch.gone(),knownPids:seen,queryPid:pid=>scopedQuery('-p',pid),deadline:queryDeadline});cleanup=true;}catch(e){problem=problem||e;}
  cleanupElapsedMs=performance.now()-(queryDeadline-5000);
  for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.removeListener(sig,cancel);
  try{verify();check(fs.readFileSync(root+'/confined.sb','utf8')===profile,'Profile changed');budget();}catch(e){problem=problem||e;}
  const report={schema:1,kind:'owned-metadata-controls',candidateStatus:'BLOCKED',status:problem?'failed':'passed',problem:problem?.message,pythonIdentity,sourcePins:pins,sourceManifestSha256:manifestHash,helperSha256:helperHash,profileSha256:digest(profile),argv,env,osRelease:require('node:os').release(),appExit:channel.appExit,supervisorExit:exit,operationBudgetMs:20000,operationElapsedMs,cleanupVerified:cleanup,cleanupBudgetMs:5000,cleanupElapsedMs,knownPids:[...seen],observations:watch.observations,samples,controls:passed,worker:result};
  fs.writeFileSync(root+'/result.json',JSON.stringify(report,null,2)+'\n',{flag:'wx',mode:0o600});
  if(!closed){child.unref();child.stdin.destroy();child.stdio[3].destroy();}
 }
 if(problem)throw problem;
 return {root,passed,cleanup};
}
module.exports={SOURCES,CASES,validateResult,validateWitnesses,deadlineQuery,verifyCleanup,observeOperation,run};
if(require.main===module)run(process.argv.slice(2)).then(x=>console.log(JSON.stringify(x))).catch(e=>{console.error(e.message);process.exitCode=1;});
