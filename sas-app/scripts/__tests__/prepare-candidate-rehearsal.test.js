'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const p = require('../prepare-candidate-rehearsal');
const consumer = require('../release-candidate-rehearsal');
const smoke = require('../release-headless-smoke');
const contract = require('../rust-release-contract');
const sha = v => crypto.createHash('sha256').update(v).digest('hex');
const h = c => c.repeat(64);
const clone = v => structuredClone(v);
const metadata = {schema:1,relativePath:'release-smoke/arm64/owned-process-metadata',sha256:h('5'),stageReceiptSha256:h('6')};
// Every phase uses synthetic byte maps. No app assembly, tool execution or mount occurs in this suite.
function fixture() {
  const files=new Map(),writes=[],calls=[];
  const put=(file,value)=>{const raw=Buffer.isBuffer(value)?value:Buffer.from(p.canonical(value));files.set(file,raw);return {file,sha256:sha(raw)};};
  const scratch='/private/tmp/sas-candidate-rehearsal-'+'a'.repeat(32), appRoot='/private/tmp/producer-fixture/app';
  const r={schema:1,kind:'candidate-preparation-review',scope:'synthetic-project-only',scratch,
    appSourceSha256:h('1'),releaseReadinessSha256:'',coreCommit:'a'.repeat(40),childCommit:'b'.repeat(40),importerArtifact:'absent',
    roots:{electron:'/private/tmp/electron-input',payload:'/private/tmp/compiled-input',resources:'/private/tmp/native-input'},
    inventory:null,provenance:null,metadataHelper:metadata,tools:{},
    signTargets:[{path:'Contents/MacOS/Electron',kind:'file',entitlements:null},{path:'.',kind:'bundle',entitlements:null}],
    bundleId:'com.signalsandsorcery.candidate.'+'a'.repeat(32),
    limits:{maxEntries:1000,maxFileBytes:1048576,maxInputBytes:10485760,maxScratchBytes:31457280,minFreeBytes:1048576,commandSeconds:30,commandLogBytes:4096},
    executionApproval:{file:'/private/tmp/producer-fixture/approval.json',sha256:h('0')}};
  const audit={schema:1,status:'pending',importer:'pending',blockers:['full parity','provenance','bootstrap']};
  r.releaseReadinessSha256=put(appRoot+'/build/rust-release-readiness.json',audit).sha256;
  for(const name of ['codesign','hdiutil','plutil']){const t=put('/usr/bin/'+name,Buffer.from('mock-'+name));r.tools[name]={...t,closure:put('/private/tmp/producer-fixture/'+name+'-closure.json',{schema:1,kind:'reviewed-tool-closure',files:[t]})};}
  const input=(root,source,text)=>{const bytes=Buffer.from(text),dst=root==='electron'?source:root==='payload'?'Contents/Resources/app/'+source:'Contents/Resources/'+source;put(r.roots[root]+'/'+source,bytes);return {root,source,destination:dst,type:'file',mode:source.endsWith('Electron')?0o755:0o644,bytes:bytes.length,sha256:sha(bytes),target:null};};
  const inv={schema:1,kind:'candidate-input-inventory',entries:[input('electron','Contents/Info.plist','plist'),input('electron','Contents/MacOS/Electron','mock-executable'),input('payload','package.json','{}'),input('payload','dist/main/main-entry.js','refuse();')]};
  r.inventory=put('/private/tmp/producer-fixture/inventory.json',inv);
  const dependency=put('/private/tmp/producer-fixture/dependency-source.js',Buffer.from('mock dependency source'));
  const deps=put('/private/tmp/producer-fixture/dependencies.json',{schema:1,kind:'compiled-app-dependency-closure',files:[dependency]});
  const compiledPayloadSha256=p.objectHash(p.validateInventory(inv,r).entries.filter(e=>e.root==='payload'));
  const buildReceipt=put('/private/tmp/producer-fixture/build.json',{schema:1,kind:'compiled-app-inputs',status:'built',appSourceSha256:r.appSourceSha256,dependencyClosure:deps,compiledPayloadSha256});
  r.provenance=put('/private/tmp/producer-fixture/provenance.json',{schema:1,kind:'compiled-candidate-input-provenance',appSourceSha256:r.appSourceSha256,dependencyClosureSha256:deps.sha256,compiledPayloadSha256,inventorySha256:r.inventory.sha256,buildReceipt});
  const paths=p.layout(r);
  let reviewRef,plan,approval;
  function seal() {
    plan=p.commandPlan(r,r.inventory.sha256);
    const ownerReceipt=put('/private/tmp/producer-fixture/owner.json',{schema:1,kind:'candidate-mount-owner',planSha256:p.objectHash(plan),scratch,ownerId:'f'.repeat(32),detachArgv:plan.detach.argv,status:'armed'});
    approval={schema:1,kind:'candidate-preparation-execution-approval',status:'reviewed',planSha256:p.objectHash(plan),scratch,ownerReceipt};
    r.executionApproval=put(r.executionApproval.file,approval);
    reviewRef=put('/private/tmp/producer-fixture/review.json',r);
    return {review:reviewRef.file,'review-sha256':reviewRef.sha256};
  }
  const options=seal();
  const io={appRoot,
    read(file,cap){calls.push('read:'+file);assert.ok(Number.isSafeInteger(cap));const raw=files.get(file);assert.ok(raw,'Unknown mock read '+file);if(raw.length>cap)throw Error('Bounded regular file');return raw;},
    digest(file,cap){calls.push('digest:'+file);const raw=files.get(file);assert.ok(raw,'Unknown mock digest '+file);if(raw.length>cap)throw Error('Bounded regular file');return sha(raw);},
    sourceHash:()=>r.appSourceSha256,free:()=>10**12,owned:file=>calls.push('owned:'+file),
    create:()=>calls.push('create'),mkdir:file=>calls.push('mkdir:'+file),inspect:()=> 'stable-identity',
    walk(root,cap){calls.push('walk:'+root);const out=new Set();for(const file of files.keys())if(file.startsWith(root+'/'))for(let rel=file.slice(root.length+1);rel!=='.';rel=path.posix.dirname(rel))out.add(rel);assert.ok(out.size<=cap);return [...out].sort();},
    copy:(file,dest,e)=>{calls.push('copy');assert.equal(sha(files.get(file)),e.sha256);files.set(dest,files.get(file));},
    write(file,value){if(files.has(file))throw Error('EEXIST');writes.push({file,value});put(file,value);},
    stage:()=>({core:{commit:r.coreCommit},hostChild:{commit:r.childCommit}}),metadata:()=>metadata,
    stat:file=>file===paths.image?{isDirectory:()=>true,isSymbolicLink:()=>false,dev:2,ino:100}:{isDirectory:()=>true,isFile:()=>true,isSymbolicLink:()=>false,dev:1,ino:99,nlink:1,size:files.get(file)?.length||0},
    safety:(ready,binding)=>smoke.assertSafetyReview(appRoot,ready,binding,file=>io.read(file,8388608)),
    inventory:async()=>h('8')};
  function execution() {
    const checked=p.validateInventory(inv,r), dirs=new Set();
    const entries=checked.entries.map(e=>{for(let d=require('node:path').posix.dirname(e.destination);d!=='.';d=require('node:path').posix.dirname(d))dirs.add(d);return {path:e.destination,type:e.type,mode:e.mode,bytes:e.bytes,sha256:e.sha256,target:e.target};});
    entries.push(...[...dirs].map(path=>({path,type:'directory',mode:0o755,bytes:0,sha256:null,target:null})));
    entries.sort((a,b)=>a.path<b.path?-1:1);
    const signedInventory=put(paths.evidence+'/signed.json',{schema:1,kind:'candidate-signed-inventory',entries});
    io.scan=()=>clone(entries);
    const commands=plan.commands.map((cmd,i)=>{
      const identity={pid:100+i,startToken:'123.45:'+i,executableSha256:r.tools[require('node:path').basename(cmd.argv[0])].sha256};
      const receipt=put(paths.evidence+'/cleanup-'+i+'.json',{schema:1,kind:'candidate-command-cleanup',planSha256:p.objectHash(plan),commandId:cmd.id,identity,descendants:'none',status:'verified'});
      return {id:cmd.id,argv:clone(cmd.argv),cwd:cmd.cwd,environmentSha256:p.objectHash(cmd.env),identity,elapsedMs:10,exitCode:0,signal:null,cleanup:{status:'verified',receipt},log:put(paths.evidence+'/log-'+i+'.txt',Buffer.from('mock observation'))};
    });
    const artifactSha256=put(paths.artifact,Buffer.from('mock artifact')).sha256;
    const mount={state:'mounted',readOnly:true,device:'/dev/disk42s1',mountpoint:paths.image,artifactSha256,ownerReceipt:approval.ownerReceipt,cleanup:{status:'pending-owned',requiredArgv:plan.detach.argv,ownerReceipt:approval.ownerReceipt}};
    const receipt={schema:1,kind:'candidate-preparation-execution',reviewSha256:reviewRef.sha256,planSha256:p.objectHash(plan),commands,signedInventory,artifactSha256,mount};
    const save=()=>{const er=put(paths.evidence+'/execution.json',receipt);return {...options,'execution-receipt':er.file,'execution-receipt-sha256':er.sha256};};
    return {receipt,entries,save};
  }
  function safety(prepared) {
    const controls={};for(const check of ['protected-files','scratch-writes','descendant-inheritance','cfprefsd-mach','loopback-network','electron-owned-preferences','electron-temp-cache']) {
      const ref=put(appRoot+'/build/release-evidence/'+check+'.json',{observed:check});controls[check]={status:'passed',file:'release-evidence/'+check+'.json',sha256:ref.sha256};
    }
    const sr=put(appRoot+'/build/release-evidence/safety.json',{schema:1,kind:'smoke-sandbox-review',status:'passed',appSourceSha256:r.appSourceSha256,inventorySha256:prepared.inventorySha256,osRelease:os.release(),controls});
    const reference=put('/private/tmp/producer-fixture/safety-ref.json',{file:'release-evidence/safety.json',sha256:sr.sha256});
    const pr={file:paths.evidence+'/prepared.json',sha256:sha(files.get(paths.evidence+'/prepared.json'))};
    return {prepared:pr.file,'prepared-sha256':pr.sha256,'safety-reference':reference.file,'safety-reference-sha256':reference.sha256};
  }
  return {r,inv,io,files,writes,calls,options,paths,put,seal,execution,safety,get plan(){return plan;}};
}

test('three phases preserve pending readiness and emit exact existing consumer input',async()=>{
  const f=fixture(),before=f.files.get(f.io.appRoot+'/build/rust-release-readiness.json');
  const staged=p.prepare(f.options,f.io);assert.equal(staged.status,'staged');
  const e=f.execution(),prepared=await p.finalize(e.save(),f.io);
  assert.equal(prepared.releaseEligible,false);assert.equal(prepared.publicationReady,false);assert.equal(prepared.auditDisposition,'not-assessed');assert.equal(prepared.mountCleanup.status,'pending-owned');
  const review=await p.bindSmoke(f.safety(prepared),f.io);assert.deepEqual(consumer.validateReview(review),review);
  assert.equal(review.artifactSha256,prepared.artifactSha256);assert.equal(review.inventorySha256,prepared.inventorySha256);
  assert.equal(f.files.get(f.io.appRoot+'/build/rust-release-readiness.json'),before);
  assert.deepEqual(f.writes.map(w=>w.file.split('/').at(-1)),['command-plan.json','staged.json','prepared.json','rehearsal-review.json']);
});
test('CLI has exactly three phases, pinned inputs, no bypass or execution flag',()=>{
  const args=['prepare','--review','/private/tmp/a.json','--review-sha256',h('a')];assert.equal(p.parseArgs(args).phase,'prepare');
  for(const bad of [[],['publish'],[...args,'--execute'],[...args,'--skip-ready','true'],['prepare','--review','relative','--review-sha256',h('a')]])assert.throws(()=>p.parseArgs(bad));
});
test('immutable exact argv command plan: candidate ad-hoc only, isolated command HOME, explicit separate detach',()=>{
  const f=fixture(),plan=f.plan;assert.equal(plan.automaticExecution,false);assert.equal(plan.releaseEligible,false);
  assert.throws(()=>plan.commands[0].argv.push('--hidden'));assert.throws(()=>plan.commands[0].env.HOME='/real/home');
  assert.ok(plan.commands.every(c=>Array.isArray(c.argv)&&c.cwd===f.r.scratch&&c.seconds===30));
  assert.equal(plan.commands[0].env.HOME,f.r.scratch+'/command-home');
  assert.equal(plan.commands.find(c=>c.id==='sign-0').argv[3],'-');
  assert.ok(!plan.commands.some(c=>c.id==='dmg-detach'));assert.deepEqual(plan.detach.argv,['/usr/bin/hdiutil','detach',f.paths.image]);
  assert.ok(!JSON.stringify(plan).includes('electron-builder'));
});
for(const [name,mutate] of Object.entries({
  unknown:r=>r.publish=true,scope:r=>r.scope='release',scratch:r=>r.scratch='/private/tmp/reused',overlap:r=>r.roots.payload=r.roots.electron,
  live:r=>r.roots.payload='/Users/user/Library/Application Support/signals-and-sorcery',relative:r=>r.roots.payload='payload',
  pathNormalization:r=>r.roots.payload='/private/tmp/a/../b',sourceHashType:r=>r.appSourceSha256=[h('1')],
  tool:r=>r.tools.codesign.file='/bin/sh',limit:r=>r.limits.maxFileBytes=2**40,commandLimit:r=>r.limits.commandSeconds=601,
  signingOrder:r=>r.signTargets.reverse(),resourceSigning:r=>r.signTargets.unshift({path:'Contents/Resources/app/package.json',kind:'file',entitlements:null}),
  targetType:r=>r.signTargets[0].kind=['file'],
  frameworkRoot:r=>r.signTargets.splice(1,0,{path:'Contents/Frameworks/Electron Framework.framework',kind:'bundle',entitlements:null}),
  frameworkCurrent:r=>r.signTargets.splice(1,0,{path:'Contents/Frameworks/Electron Framework.framework/Versions/Current',kind:'bundle',entitlements:null}),
  unmodelledBundle:r=>r.signTargets.splice(1,0,{path:'Contents/PlugIns/X.bundle',kind:'bundle',entitlements:null}),
  entitlementsOutsideReadRoots:r=>r.signTargets[0].entitlements={file:path.join(os.homedir(),'sas-platform','entitlements.plist'),sha256:h('1')}
}))test('review rejects '+name+' before effects',()=>{const f=fixture();mutate(f.r);const ref=f.put(f.options.review,f.r);assert.throws(()=>p.prepare({...f.options,'review-sha256':ref.sha256},f.io));assert.ok(!f.calls.includes('create'));});
for(const [name,mutate] of Object.entries({
  collision:inv=>inv.entries.push(clone(inv.entries[0])),caseCollision:inv=>{const e=clone(inv.entries[0]);e.source='contents/info.PLIST';e.destination=e.source;inv.entries.push(e);},
  parentCase:inv=>{const e=clone(inv.entries[0]);e.source='contents/other';e.destination=e.source;inv.entries.push(e);},
  parentFile:inv=>{const e=clone(inv.entries[0]);e.source='Contents';e.destination=e.source;inv.entries.push(e);},
  traversal:inv=>inv.entries[0].source='../outside',oversize:inv=>inv.entries[0].bytes=2**40,missingTarget:inv=>inv.entries.splice(1,1),
  root:inv=>inv.entries[0].root='other',enum:inv=>inv.entries[0].type=['file'],
  dangling:inv=>inv.entries.push({root:'electron',source:'link',destination:'link',type:'symlink',mode:null,bytes:7,sha256:sha('missing'),target:'missing'}),
  escape:inv=>inv.entries.push({root:'electron',source:'link',destination:'link',type:'symlink',mode:null,bytes:7,sha256:sha('../exit'),target:'../exit'}),
  linkPermissionBits:inv=>inv.entries.push({root:'electron',source:'link',destination:'link',type:'symlink',mode:0o755,bytes:18,sha256:sha('Contents/Info.plist'),target:'Contents/Info.plist'})
}))test('inventory rejects '+name,()=>{const f=fixture();mutate(f.inv);assert.throws(()=>p.validateInventory(f.inv,f.r));});
test('internal framework link accepted, cyclic alias rejected',()=>{const f=fixture(),target='Contents/Info.plist';f.inv.entries.push({root:'electron',source:'link',destination:'link',type:'symlink',mode:null,bytes:target.length,sha256:sha(target),target});p.validateInventory(f.inv,f.r);Object.assign(f.inv.entries.at(-1),{target:'link',bytes:4,sha256:sha('link')});assert.throws(()=>p.validateInventory(f.inv,f.r),/cycle/);});
for(const fault of ['capacity','source','readiness','input','dependency','approval','owner','stage','helper','copyDrift'])test('prepare fails closed on '+fault,()=>{
  const f=fixture();
  if(fault==='capacity')f.io.free=()=>0;
  if(fault==='source')f.io.sourceHash=()=>h('9');
  if(fault==='readiness')f.files.set(f.io.appRoot+'/build/rust-release-readiness.json',Buffer.from('{}'));
  if(fault==='input')f.files.set(f.r.roots.payload+'/package.json',Buffer.from('changed'));
  if(fault==='dependency')f.files.set('/private/tmp/producer-fixture/dependency-source.js',Buffer.from('changed'));
  if(fault==='approval')f.files.set(f.r.executionApproval.file,Buffer.from('{}'));
  if(fault==='owner')f.files.set('/private/tmp/producer-fixture/owner.json',Buffer.from('{}'));
  if(fault==='stage')f.io.stage=()=>{throw Error('native receipt absent');};
  if(fault==='helper')f.io.metadata=()=>({...metadata,sha256:h('9')});
  if(fault==='copyDrift'){let n=0;f.io.inspect=()=>++n<5?'stable':'changed';}
  assert.throws(()=>p.prepare(f.options,f.io));assert.ok(!f.writes.some(w=>w.file.endsWith('/staged.json')));
  if(!['stage','helper','copyDrift'].includes(fault))assert.ok(!f.calls.includes('create'));
});
for(const [name,mutate] of Object.entries({
  missingCommand:e=>e.commands.pop(),argv:e=>e.commands[0].argv.push('--extra'),cwd:e=>e.commands[0].cwd='/private/tmp',
  environment:e=>e.commands[0].environmentSha256=h('9'),executable:e=>e.commands[0].identity.executableSha256=h('9'),
  pid:e=>e.commands[0].identity.pid=0,elapsed:e=>e.commands[0].elapsedMs=30001,exit:e=>e.commands[0].exitCode=1,signal:e=>e.commands[0].signal='SIGTERM',
  processCleanup:e=>e.commands[0].cleanup.status='pending',missingIdentity:e=>delete e.commands[0].identity,
  mount:e=>e.mount.state='detached',writable:e=>e.mount.readOnly=false,device:e=>e.mount.device='/tmp/disk',mountpoint:e=>e.mount.mountpoint='/private/tmp/other',
  mountArtifact:e=>e.mount.artifactSha256=h('9'),mountCleanup:e=>e.mount.cleanup.status='verified',detach:e=>e.mount.cleanup.requiredArgv=['/bin/sh'],
  mountOwner:e=>e.mount.ownerReceipt.sha256=h('9'),unknown:e=>e.publicationReady=true
}))test('finalize rejects '+name+' without prepared success',async()=>{const f=fixture();p.prepare(f.options,f.io);const e=f.execution();mutate(e.receipt);await assert.rejects(p.finalize(e.save(),f.io));assert.ok(!f.writes.some(w=>w.file.endsWith('/prepared.json')));});
for(const fault of ['plan','staged','signedInventory','signedMutation','workBytes','mountedBytes','artifact','postArtifact','unmounted','postMount','cleanupBinding','logCap','receiptLocation'])test('finalize detects '+fault,async()=>{
  const f=fixture();p.prepare(f.options,f.io);const e=f.execution();
  if(fault==='plan')f.files.set(f.paths.evidence+'/command-plan.json',Buffer.from('{}'));
  if(fault==='staged')f.files.set(f.paths.evidence+'/staged.json',Buffer.from('{}'));
  if(fault==='signedInventory')f.files.set(e.receipt.signedInventory.file,Buffer.from('{}'));
  if(fault==='signedMutation'){e.entries.find(e=>e.path.endsWith('package.json')).sha256=h('9');e.receipt.signedInventory=f.put(e.receipt.signedInventory.file,{schema:1,kind:'candidate-signed-inventory',entries:e.entries});}
  if(fault==='workBytes'||fault==='mountedBytes'){const scan=f.io.scan;f.io.scan=root=>root===(fault==='workBytes'?f.paths.work:f.paths.app)?[]:scan(root);}
  if(fault==='artifact')f.files.set(f.paths.artifact,Buffer.from('changed'));
  if(fault==='postArtifact'){const d=f.io.digest;let n=0;f.io.digest=(file,cap)=>file===f.paths.artifact&&++n===2?h('9'):d(file,cap);}
  if(fault==='unmounted'||fault==='postMount'){const st=f.io.stat;let n=0;f.io.stat=file=>{const s=st(file);if(file===f.paths.image&&(fault==='unmounted'||++n===2))return {...s,dev:1};return s;};}
  if(fault==='cleanupBinding'){const c=e.receipt.commands[0],old=JSON.parse(f.files.get(c.cleanup.receipt.file));old.commandId='wrong';c.cleanup.receipt=f.put(c.cleanup.receipt.file,old);}
  if(fault==='logCap'){const c=e.receipt.commands[0];c.log=f.put(c.log.file,Buffer.alloc(4097));}
  let opts=e.save();if(fault==='receiptLocation'){const ref=f.put('/private/tmp/outside.json',e.receipt);opts={...opts,'execution-receipt':ref.file,'execution-receipt-sha256':ref.sha256};}
  await assert.rejects(p.finalize(opts,f.io));assert.ok(!f.writes.some(w=>w.file.endsWith('/prepared.json')));
});
test('bind-smoke requires seven actual pinned controls, cannot substitute pending or stale safety',async()=>{
  for(const fault of ['missing','pending','stale','inventory','late-readiness']){
    const f=fixture();p.prepare(f.options,f.io);const e=f.execution(),prepared=await p.finalize(e.save(),f.io),opts=f.safety(prepared);
    const file=f.io.appRoot+'/build/release-evidence/safety.json',review=JSON.parse(f.files.get(file));
    if(fault==='missing')delete review.controls['cfprefsd-mach'];
    if(fault==='pending')review.status='pending';
    if(fault==='inventory')review.inventorySha256=h('9');
    if(fault==='stale')f.files.set(f.io.appRoot+'/build/release-evidence/protected-files.json',Buffer.from('{}'));
    if(fault==='late-readiness'){const safety=f.io.safety;f.io.safety=(...args)=>{safety(...args);f.files.set(f.io.appRoot+'/build/rust-release-readiness.json',Buffer.from('{}'));};}
    const sr=f.put(file,review),reference=f.put(opts['safety-reference'],{file:'release-evidence/safety.json',sha256:sr.sha256});opts['safety-reference-sha256']=reference.sha256;
    await assert.rejects(p.bindSmoke(opts,f.io));assert.ok(!f.writes.some(w=>w.file.endsWith('/rehearsal-review.json')));
  }
});
test('exclusive evidence write refuses collision without overwriting',()=>{const f=fixture();f.files.set(f.paths.evidence+'/command-plan.json',Buffer.from('old'));assert.throws(()=>p.prepare(f.options,f.io),/EEXIST/);assert.equal(f.files.get(f.paths.evidence+'/command-plan.json').toString(),'old');});
test('strict JSON rejects duplicate escaped keys, trailing bytes, invalid UTF-8 and deep structures',()=>{
  for(const text of ['{"a":1,"a":2}','{"a":1,"\\u0061":2}','{} garbage','['.repeat(66)+'0'+']'.repeat(66),'[1,]'])assert.throws(()=>p.parseJSON(Buffer.from(text)));
  assert.throws(()=>p.parseJSON(Buffer.from([0xff])));assert.deepEqual(p.parseJSON(Buffer.from('{"x":[true,null,"ok"]}')),{x:[true,null,'ok']});
});
test('real file primitives bound reads/copies, reject hardlinks/symlink ancestors, preserve collisions',t=>{
  const dir=fs.mkdtempSync('/private/tmp/sas-producer-pure-');t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const src=dir+'/input.txt';fs.writeFileSync(src,'plain synthetic bytes');const bytes=fs.readFileSync(src);
  assert.equal(p.fileDigest(src,bytes.length),sha(bytes));assert.throws(()=>p.readFile(src,bytes.length-1),/Bounded/);
  const entry={bytes:bytes.length,sha256:sha(bytes),mode:0o644};p.copyFile(src,dir+'/copy.txt',entry,100);assert.equal(fs.readFileSync(dir+'/copy.txt').toString(),bytes.toString());
  assert.throws(()=>p.copyFile(src,dir+'/copy.txt',entry,100),/EEXIST/);
  fs.symlinkSync(src,dir+'/link');assert.throws(()=>p.readFile(dir+'/link',100));
  fs.mkdirSync(dir+'/real');fs.symlinkSync(dir+'/real',dir+'/alias');assert.throws(()=>p.readFile(dir+'/alias/missing',100),/ancestor/);
  fs.linkSync(src,dir+'/hard');assert.throws(()=>p.fileDigest(src,100),/Bounded/);
});
test('concrete resource adapter reuses strict packaged production validator',t=>{
  t.mock.method(contract,'assertNoRetired',()=>{});const call=t.mock.method(contract,'validateStage',()=>({sentinel:true}));
  const f=fixture(),io=p.makeIO('/private/tmp/app');io.stage('/private/tmp/resources',f.r);
  assert.deepEqual(call.mock.calls[0].arguments,['/private/tmp/resources/sas-core/arm64',{coreCommit:f.r.coreCommit,childCommit:f.r.childCommit,importer:'retired'},{packaged:true}]);
});
test('framework version bundle accepted, framework root refused',()=>{
  const f=fixture(),r=clone(f.r);r.signTargets.splice(1,0,{path:'Contents/Frameworks/Electron Framework.framework/Versions/A',kind:'bundle',entitlements:null});p.validateReview(r);
  r.signTargets[1].path='Contents/Frameworks/Electron Framework.framework';assert.throws(()=>p.validateReview(r),/framework\/Versions/);
});
test('every app Contents/MacOS executable must be an earlier file target',()=>{
  const f=fixture();p.validateInventory(f.inv,f.r);
  const extra={root:'electron',source:'Contents/MacOS/Extra',destination:'Contents/MacOS/Extra',type:'file',mode:0o755,bytes:1,sha256:sha('x'),target:null};
  const inv=clone(f.inv);inv.entries.push(extra);assert.throws(()=>p.validateInventory(inv,f.r),/earlier file target/);
  const r=clone(f.r);r.signTargets.unshift({path:'Contents/MacOS/Extra',kind:'file',entitlements:null});p.validateInventory(inv,r);
  // A nested helper app needs its own executable signed before its seal.
  const helper='Contents/Frameworks/H.app',inv2=clone(f.inv),r2=clone(f.r);
  inv2.entries.push({root:'electron',source:helper,destination:helper,type:'directory',mode:0o755,bytes:0,sha256:null,target:null},{...extra,source:helper+'/Contents/MacOS/H',destination:helper+'/Contents/MacOS/H'});
  r2.signTargets.splice(1,0,{path:helper,kind:'bundle',entitlements:null});assert.throws(()=>p.validateInventory(inv2,r2),/earlier file target/);
  r2.signTargets.splice(1,0,{path:helper+'/Contents/MacOS/H',kind:'file',entitlements:null});p.validateInventory(inv2,r2);
});
test('prepare refuses an input file absent from the inventory before creating output',()=>{
  const f=fixture();f.files.set(f.r.roots.electron+'/Contents/Resources/default_app.asar',Buffer.from('default'));
  assert.throws(()=>p.prepare(f.options,f.io),/Unlisted input electron: Contents\/Resources/);assert.ok(!f.calls.includes('create'));
  const g=fixture();g.files.set(g.r.roots.payload+'/stray.js',Buffer.from('x'));assert.throws(()=>p.prepare(g.options,g.io),/Unlisted input payload: stray.js/);assert.ok(!g.calls.includes('create'));
  const k=fixture();k.io.walk=(root,cap)=>Array.from({length:cap+1},(_,i)=>'f'+i);assert.throws(()=>p.prepare(k.options,k.io),/Input entry cap/);assert.ok(!k.calls.includes('create'));
});
test('read roots exclude the wider home and platform checkout',()=>{
  for(const file of [path.join(os.homedir(),'sas-platform','CLAUDE.md'),path.join(os.homedir(),'.zshrc'),'/etc/passwd'])assert.throws(()=>p.readFile(file,100),/Read outside/);
});
test('real default-umask symlinks pass inspect, walk, scanBundle and derivedInventory',t=>{
  const root=fs.mkdtempSync('/private/tmp/sas-producer-links-');t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const fw='Contents/Frameworks/X.framework',files={'Contents/Info.plist':'plist','Contents/MacOS/Electron':'exe','Contents/Resources/app/package.json':'{}','Contents/Resources/app/dist/main/main-entry.js':'x();',[fw+'/Versions/A/X']:'fw'};
  for(const [rel,text] of Object.entries(files)){fs.mkdirSync(path.dirname(root+'/'+rel),{recursive:true,mode:0o755});fs.writeFileSync(root+'/'+rel,text,{mode:rel.endsWith('Electron')||rel.endsWith('/X')?0o755:0o644});}
  // Real links, created under the default umask like Electron.app's framework links.
  const links={[fw+'/Versions/Current']:'A',[fw+'/X']:'Versions/Current/X'};for(const [rel,target] of Object.entries(links))fs.symlinkSync(target,root+'/'+rel);
  if(process.platform==='darwin')assert.notEqual(fs.lstatSync(root+'/'+fw+'/X').mode&0o777,0o777);
  const io=p.makeIO(),limits={maxEntries:100,maxFileBytes:4096,maxScratchBytes:65536};
  const scanned=p.scanBundle(root,limits,io);
  for(const e of scanned.filter(e=>e.type==='symlink'))assert.equal(e.mode,null);
  const entries=scanned.map(e=>({root:'electron',source:e.path,destination:e.path,type:e.type,mode:e.mode,bytes:e.bytes,sha256:e.sha256,target:e.target}));
  for(const e of entries)io.inspect(root+'/'+e.source,e);
  const f=fixture(),r={...clone(f.r),roots:{...f.r.roots,electron:root},signTargets:[{path:'Contents/MacOS/Electron',kind:'file',entitlements:null},{path:fw+'/Versions/A/X',kind:'file',entitlements:null},{path:fw+'/Versions/A',kind:'bundle',entitlements:null},{path:'.',kind:'bundle',entitlements:null}]};
  p.validateReview(r);const checked=p.validateInventory({schema:1,kind:'candidate-input-inventory',entries},r);
  p.derivedInventory(p.scanBundle(root,limits,io),checked,r);
  assert.deepEqual(io.walk(root,100),[...scanned.map(e=>e.path)].sort((a,b)=>a<b?-1:a>b?1:0).sort());
  assert.ok(!io.walk(root,100).includes(fw+'/Versions/Current/X'),'walk never descends through a link');
  const only={...r,roots:{electron:root}};p.assertListedInputs(only,checked,io);
  fs.writeFileSync(root+'/Contents/Resources/default_app.asar','d');assert.throws(()=>p.assertListedInputs(only,checked,io),/Unlisted input/);
  assert.throws(()=>io.inspect(root+'/'+fw+'/X',{type:'symlink',target:'Versions/A/X',mode:null}),/Input link/);
});
function frameworkCase(listBinary,signBinary) {
  const f=fixture(),v='Contents/Frameworks/Mantle.framework/Versions/A',inv=clone(f.inv),r=clone(f.r);
  inv.entries.push({root:'electron',source:v,destination:v,type:'directory',mode:0o755,bytes:0,sha256:null,target:null});
  if(listBinary)inv.entries.push({root:'electron',source:v+'/Mantle',destination:v+'/Mantle',type:'file',mode:0o755,bytes:2,sha256:sha('fw'),target:null});
  r.signTargets.splice(1,0,{path:v,kind:'bundle',entitlements:null});
  if(signBinary)r.signTargets.splice(1,0,{path:v+'/Mantle',kind:'file',entitlements:null});
  return ()=>p.validateInventory(inv,r);
}
test('framework version seal refused when its main binary is omitted from inventory or signing',()=>{
  assert.throws(frameworkCase(false,false),/Framework binary missing from inventory: .*Mantle\.framework\/Versions\/A\/Mantle/);
  assert.throws(frameworkCase(true,false),/Framework binary must be an earlier file target/);
});
test('framework version seal accepted when its main binary is listed and signed earlier',()=>{frameworkCase(true,true)();});
