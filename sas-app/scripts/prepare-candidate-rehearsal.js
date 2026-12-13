#!/usr/bin/env node
'use strict';
/** Candidate-only file producer. Never starts a process, executes a hook, or changes release readiness.
 * Native work is an immutable argv plan for the separately reviewed owner. All native resource inputs
 * must ALREADY have their packaged-native/packaged-helper signed-byte receipts; this is not a signer.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const contract = require('./rust-release-contract');
const helper = require('./process-metadata-artifact');
const consumer = require('./release-candidate-rehearsal');
const smoke = require('./release-headless-smoke');
const { descriptor, sameDescriptor } = require('./release-smoke-helper-descriptor');
const APP = path.resolve(__dirname, '..');
// Read roots are derived: this app checkout, owned scratch, the super-worktrees folder and the fixed system tool roots.
const READ_ROOTS = Object.freeze([APP, '/private/tmp', path.join(os.userInfo().homedir, 'sas-worktrees'), '/usr/bin', '/usr/lib', '/System/Library'].map(p => path.resolve(p)));
// Symlink permission bits are umask noise (0755 on macOS), never identity: inventories carry this sentinel instead.
const LINK_MODE = null;
const HASH = {test: v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)};
const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const REV = {test: v => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v)};
const META_CAP = 8 * 1024 * 1024;
const DISPOSITION = Object.freeze({ releaseEligible: false, publicationReady: false, auditDisposition: 'not-assessed' });
function need(ok, message) { if (!ok) throw new Error(message); }
function exact(o, keys) { need(o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k)), 'Exact schema required: ' + keys.join(',')); }
function canonical(v) {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  need(v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isSafeInteger(v)), 'Canonical primitive');
  return JSON.stringify(v);
}
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const objectHash = v => digest(canonical(v));
function absolute(p) { need(typeof p === 'string' && p.startsWith('/') && !p.includes('\0') && path.normalize(p) === p && p !== '/' && !p.endsWith('/'), 'Canonical absolute path'); return p; }
function relative(p) { need(typeof p === 'string' && p && !p.includes('\0') && !p.includes('\\') && !path.isAbsolute(p) && path.posix.normalize(p) === p && p.split('/').every(x => x !== '.' && x !== '..' && x), 'Safe relative path'); return p; }
function within(root, p) { return p === root || p.startsWith(root + '/'); }
function uint(n, max) { need(Number.isSafeInteger(n) && n >= 0 && n <= max, 'Bounded integer'); return n; }
function allowedRead(p) {
  absolute(p);
  need(READ_ROOTS.some(root=>within(root,p)), 'Read outside explicit code/scratch/tool roots');
  return p;
}
function ref(r) { exact(r, ['file', 'sha256']); allowedRead(r.file); need(HASH.test(r.sha256), 'Reference hash'); return r; }
function layout(r) { return { work: r.scratch + '/work/Signals & Sorcery.app', image: r.scratch + '/image', app: r.scratch + '/image/Signals & Sorcery.app', artifact: r.scratch + '/candidate.dmg', evidence: r.scratch + '/evidence' }; }
function validateReview(r) {
  exact(r, ['schema','kind','scope','scratch','appSourceSha256','releaseReadinessSha256','coreCommit','childCommit','importerArtifact','roots','inventory','provenance','metadataHelper','tools','signTargets','bundleId','limits','executionApproval']);
  need(r.schema === 1 && r.kind === 'candidate-preparation-review' && r.scope === 'synthetic-project-only', 'Candidate preparation scope');
  need(typeof r.scratch==='string' && /^\/private\/tmp\/sas-candidate-rehearsal-[a-f0-9]{32}$/.test(r.scratch), 'Owned scratch grammar');
  need(HASH.test(r.appSourceSha256) && HASH.test(r.releaseReadinessSha256) && REV.test(r.coreCommit) && REV.test(r.childCommit), 'Source/revision pins');
  need(['present','absent'].includes(r.importerArtifact), 'Importer presence only');
  need(r.bundleId === 'com.signalsandsorcery.candidate.' + r.scratch.slice(-32), 'Unique candidate bundle ID');
  exact(r.roots, ['electron','payload','resources']);
  for (const p of Object.values(r.roots)) { absolute(p); need(within('/private/tmp',p) && p!=='/private/tmp','Inputs require owned scratch snapshots'); need(!within(r.scratch,p) && !within(p,r.scratch), 'Inputs overlap output'); }
  const roots = Object.values(r.roots); need(roots.every((x,i) => roots.every((y,j) => i === j || (!within(x,y) && !within(y,x)))), 'Overlapping input roots');
  ref(r.inventory); ref(r.provenance); ref(r.executionApproval); descriptor(r.metadataHelper);
  exact(r.limits,['maxEntries','maxFileBytes','maxInputBytes','maxScratchBytes','minFreeBytes','commandSeconds','commandLogBytes']);
  const l = r.limits;
  uint(l.maxEntries,100000); uint(l.maxFileBytes,2**31); uint(l.maxInputBytes,8*2**30); uint(l.maxScratchBytes,24*2**30); uint(l.minFreeBytes,2**40); uint(l.commandSeconds,600); uint(l.commandLogBytes,4*2**20);
  need(Object.values(l).every(n=>n>0) && l.maxScratchBytes >= l.maxInputBytes*3, 'Positive limits and three-copy reserve');
  exact(r.tools,['codesign','hdiutil','plutil']);
  for (const [name,t] of Object.entries(r.tools)) {
    exact(t,['file','sha256','closure']); ref({file:t.file,sha256:t.sha256}); ref(t.closure);
    need(t.file === '/usr/bin/' + name, 'Fixed tool executable');
  }
  need(Array.isArray(r.signTargets) && r.signTargets.length > 0 && r.signTargets.length <= 256, 'Sign target count');
  const seen = new Set();
  for (const t of r.signTargets) {
    exact(t,['path','kind','entitlements']); need(['file','bundle'].includes(t.kind), 'Sign target kind');
    if (t.path !== '.') relative(t.path);
    need(!seen.has(t.path) && t.path!=='Contents/Resources' && !t.path.startsWith('Contents/Resources/'), 'Duplicate/resource signing target'); seen.add(t.path);
    if (t.entitlements !== null) ref(t.entitlements);
    // Only bundle shapes whose seal location the mutation model knows: '.', a nested .app, or one framework version.
    if (t.kind === 'bundle' && t.path !== '.') {
      need(!t.path.endsWith('.framework'), 'Sign framework/Versions/<V>, not the framework root');
      need(t.path.endsWith('.app') || /(?:^|\/)[^/]+\.framework\/Versions\/(?!Current$)[^/]+$/.test(t.path), 'Bundle target must be a .app or a framework version');
    }
  }
  need(r.signTargets.at(-1).path === '.' && r.signTargets.at(-1).kind === 'bundle', 'App seal must be last');
  // Descendants must be sealed before their containing code bundle.
  r.signTargets.forEach((t,i)=>{ if(t.kind==='bundle') need(!r.signTargets.slice(i+1).some(u=>t.path==='.' || within(t.path,u.path)), 'Inside-out signing order'); });
  return structuredClone(r);
}
function validateInventory(inv, r) {
  exact(inv,['schema','kind','entries']); need(inv.schema===1 && inv.kind==='candidate-input-inventory' && Array.isArray(inv.entries) && inv.entries.length<=r.limits.maxEntries, 'Inventory bound');
  const seen=new Map(), folded=new Set(), prefixSpellings=new Map(); let bytes=0;
  for(const e of inv.entries) {
    const keys=['root','source','destination','type','mode','bytes','sha256','target']; exact(e,keys);
    need(Object.hasOwn(r.roots,e.root), 'Unknown input root'); relative(e.source); relative(e.destination);
    need(['file','directory','symlink'].includes(e.type), 'Inventory type'); uint(e.bytes,r.limits.maxFileBytes); if(e.type!=='symlink')uint(e.mode,0o777);
    const expected=e.root==='electron'?e.source:e.root==='payload'?'Contents/Resources/app/'+e.source:'Contents/Resources/'+e.source;
    need(e.destination===expected, 'Fixed root mapping');
    need(e.destination!=='Contents/Resources/default_app.asar', 'Default Electron app must be excluded explicitly');
    const foldedPath=e.destination.normalize('NFD').toLowerCase(); need(!folded.has(foldedPath), 'Destination case/normalization collision'); folded.add(foldedPath); need(!seen.has(e.destination), 'Destination collision'); seen.set(e.destination,e);
    for(let prefix=e.destination;prefix!=='.';prefix=path.posix.dirname(prefix)){const key=prefix.normalize('NFD').toLowerCase();need(!prefixSpellings.has(key)||prefixSpellings.get(key)===prefix,'Case/normalization ancestor collision');prefixSpellings.set(key,prefix);}
    if(e.type==='file') { need(HASH.test(e.sha256) && e.target===null && [0o644,0o755,0o600].includes(e.mode),'File identity'); bytes+=e.bytes; }
    else if(e.type==='directory') need(e.bytes===0 && e.sha256===null && e.target===null && e.mode===0o755,'Directory identity');
    else { need(e.mode===LINK_MODE && typeof e.target==='string' && e.target.length<=4096 && !e.target.includes('\0') && !path.isAbsolute(e.target) && !e.target.includes('\\'),'Relative link'); need(e.bytes===Buffer.byteLength(e.target) && e.sha256===digest(e.target),'Literal link identity'); }
    need(bytes<=r.limits.maxInputBytes,'Aggregate input cap');
  }
  for(const e of inv.entries) {
    for(let parent=path.posix.dirname(e.destination);parent!=='.';parent=path.posix.dirname(parent)) {
      need(!seen.has(parent)||seen.get(parent).type==='directory','Non-directory ancestor collision');
    }
    if(e.type==='symlink') {
      let dest=path.posix.normalize(path.posix.join(path.posix.dirname(e.destination),e.target)); const visited=new Set([e.destination]);
      for(let n=0;;n++) {
        relative(dest); need(n<32 && !visited.has(dest),'Link cycle/depth'); visited.add(dest);
        const parts=dest.split('/'); let link=null,prefix='';
        for(let i=0;i<parts.length;i++) { prefix=parts.slice(0,i+1).join('/'); if(seen.get(prefix)?.type==='symlink') {link={prefix,rest:parts.slice(i+1)};break;} }
        if(!link) { need(seen.has(dest),'Dangling link');break; }
        dest=path.posix.normalize(path.posix.join(path.posix.dirname(link.prefix),seen.get(link.prefix).target,...link.rest));
      }
    }
  }
  for(const n of ['Contents/Info.plist','Contents/Resources/app/package.json','Contents/Resources/app/dist/main/main-entry.js']) need(seen.get(n)?.type==='file','Missing app payload '+n);
  for(const t of r.signTargets) if(t.path!=='.') need(seen.get(t.path)?.type===(t.kind==='file'?'file':'directory'), 'Signing target missing/wrong type');
  // Sealing an app rewrites nothing under Contents/MacOS that the model allows unless each executable was an earlier file target.
  r.signTargets.forEach((t,i)=>{
    // Sealing a framework version rewrites its main binary <Name>.framework/Versions/<V>/<Name>: it must exist and be signed first.
    const fw=t.kind==='bundle'&&/(?:^|\/)([^/]+)\.framework\/Versions\/[^/]+$/.exec(t.path);
    if(fw){const bin=t.path+'/'+fw[1];need(seen.get(bin)?.type==='file','Framework binary missing from inventory: '+bin);need(r.signTargets.slice(0,i).some(u=>u.kind==='file'&&u.path===bin),'Framework binary must be an earlier file target: '+bin);return;}
    if(t.kind!=='bundle'||!(t.path==='.'||t.path.endsWith('.app')))return;
    const macos=(t.path==='.'?'':t.path+'/')+'Contents/MacOS/';
    for(const e of inv.entries)if(e.type==='file'&&e.destination.startsWith(macos)&&!e.destination.slice(macos.length).includes('/'))
      need(r.signTargets.slice(0,i).some(u=>u.kind==='file'&&u.path===e.destination),'Bundle executable must be an earlier file target: '+e.destination);
  });
  return {entries:[...inv.entries].sort((a,b)=>cmp(a.destination,b.destination)),bytes};
}
function freeze(v) {if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;}
function commandPlan(r, inventorySha256) {
  const p=layout(r), env={HOME:r.scratch+'/command-home',CFFIXED_USER_HOME:r.scratch+'/command-home',TMPDIR:r.scratch+'/command-tmp',PATH:'/usr/bin:/bin',LC_ALL:'C',LANG:'C'};
  const commands=[];
  const add=(id,tool,args)=>commands.push({id,argv:[r.tools[tool].file,...args],cwd:r.scratch,env,seconds:r.limits.commandSeconds,logBytes:r.limits.commandLogBytes});
  add('bundle-id','plutil',['-replace','CFBundleIdentifier','-string',r.bundleId,p.work+'/Contents/Info.plist']);
  r.signTargets.forEach((t,i)=>{
    const file=t.path==='.'?p.work:p.work+'/'+t.path;
    add('sign-'+i,'codesign',['--force','--sign','-','--timestamp=none',...(t.entitlements?['--entitlements',t.entitlements.file]:[]),file]);
    add('verify-'+i,'codesign',['--verify','--strict',file]);
  });
  add('dmg-create','hdiutil',['create','-srcfolder',r.scratch+'/work','-volname','SAS Candidate','-format','UDRO',p.artifact]);
  add('dmg-attach','hdiutil',['attach','-readonly','-nobrowse','-noautoopen','-mountpoint',p.image,p.artifact]);
  const detach={id:'dmg-detach',argv:[r.tools.hdiutil.file,'detach',p.image],cwd:r.scratch,env,seconds:r.limits.commandSeconds,logBytes:r.limits.commandLogBytes};
  const {executionApproval,...inputs}=r;
  return freeze({schema:1,kind:'candidate-preparation-command-plan',...DISPOSITION,inputIdentity:objectHash(inputs),inventorySha256,commands,detach,mountOwnerRequired:true,automaticExecution:false});
}
function parseArgs(args) {
  const phase=args[0], keys=phase==='prepare'?['--review','--review-sha256']:phase==='finalize'?['--review','--review-sha256','--execution-receipt','--execution-receipt-sha256']:phase==='bind-smoke'?['--prepared','--prepared-sha256','--safety-reference','--safety-reference-sha256']:null;
  need(keys && args.length===1+keys.length*2,'Exact phase CLI'); const out={phase};
  keys.forEach((k,i)=>{need(args[1+i*2]===k,'Exact CLI order');const v=args[2+i*2]; if(k.endsWith('sha256'))need(HASH.test(v),'CLI hash');else absolute(v);out[k.slice(2)]=v;});return out;
}
// File IO is bounded and never follows input/destination ancestors through symlinks.
function ancestors(file) {
  absolute(file); let current='/';
  for(const piece of file.split('/').slice(1,-1)) {current=path.join(current,piece);const s=fs.lstatSync(current);need(s.isDirectory()&&!s.isSymbolicLink(),'Non-directory/symlink ancestor');}
}
function identity(s) {return [s.dev,s.ino,s.size,s.mtimeMs,s.ctimeMs,s.mode,s.nlink,s.uid].join(':');}
function readFile(file,cap) {
  allowedRead(file); uint(cap,24*2**30); ancestors(file);const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {const a=fs.fstatSync(fd);need(a.isFile()&&a.nlink===1&&a.size<=cap,'Bounded regular file');const data=Buffer.alloc(a.size);let pos=0;while(pos<data.length){const n=fs.readSync(fd,data,pos,Math.min(65536,data.length-pos),pos);need(n>0,'Short read');pos+=n;}need(identity(a)===identity(fs.fstatSync(fd))&&identity(a)===identity(fs.lstatSync(file)),'Read identity drift');return data;}finally{fs.closeSync(fd);}
}
// Reject duplicate JSON keys and excessive nesting before interpreting a reviewed packet.
function parseJSON(bytes) {
  need(bytes.length<=META_CAP,'JSON cap');
  const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);let pos=0;
  const ws=()=>{while(/[\t\n\r ]/.test(text[pos]||'x'))pos++;};
  function string() {const start=pos++;while(pos<text.length){const c=text[pos++];if(c==='"')return JSON.parse(text.slice(start,pos));if(c==='\\')pos++;}throw Error('Unterminated JSON string');}
  function value(depth) {
    need(depth<=64,'JSON depth cap');ws();const c=text[pos];
    if(c==='{') {pos++;ws();const keys=new Set();if(text[pos]==='}'){pos++;return;}
      for(;;){need(text[pos]==='"','JSON key');const key=string();need(!keys.has(key),'Duplicate JSON key');keys.add(key);ws();need(text[pos++]===':','JSON colon');value(depth+1);ws();if(text[pos]==='}'){pos++;return;}need(text[pos++ ]===',','JSON object comma');ws();}
    }
    if(c==='['){pos++;ws();if(text[pos]===']'){pos++;return;}for(;;){value(depth+1);ws();if(text[pos]===']'){pos++;return;}need(text[pos++]===',','JSON array comma');}}
    if(c==='"'){string();return;}
    const match=/^(?:null|true|false|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(pos));need(match,'JSON scalar');pos+=match[0].length;
  }
  value(0);ws();need(pos===text.length,'JSON trailing bytes');return JSON.parse(text);
}
function ownedDirectory(p) {
  ancestors(p);const s=fs.lstatSync(p);
  need(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===process.getuid()&&(s.mode&0o7777)===0o700,'Private owned directory required');
}
function listDirectory(p,cap) {
  ancestors(p);need(fs.lstatSync(p).isDirectory()&&!fs.lstatSync(p).isSymbolicLink(),'Directory required');
  const dir=fs.opendirSync(p);const names=[];
  try{let entry;while((entry=dir.readSync())){need(names.length<cap,'Directory entry cap');names.push(entry.name);}}finally{dir.closeSync();}
  return names.sort();
}
// Streaming avoids allocating a DMG or native executable-sized Buffer.
function transfer(file,cap,onChunk) {
  allowedRead(file);uint(cap,24*2**30);ancestors(file);
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{const initial=fs.fstatSync(fd);need(initial.isFile()&&initial.nlink===1&&initial.size<=cap,'Bounded regular file');
    const h=crypto.createHash('sha256'),buf=Buffer.alloc(65536);let pos=0;
    while(pos<initial.size){const n=fs.readSync(fd,buf,0,Math.min(buf.length,initial.size-pos),pos);need(n>0,'Short stream');const chunk=buf.subarray(0,n);h.update(chunk);if(onChunk)onChunk(chunk);pos+=n;}
    need(identity(initial)===identity(fs.fstatSync(fd))&&identity(initial)===identity(fs.lstatSync(file)),'Stream identity drift');return {sha256:h.digest('hex'),bytes:pos};
  }finally{fs.closeSync(fd);}
}
function fileDigest(file,cap) {return transfer(file,cap).sha256;}
function copyFile(file,dest,e,cap) {
  // Verify bounds/type before creating output, then stream to a fresh inode. Failure preserves partial evidence.
  ancestors(file);const st=fs.lstatSync(file);need(st.isFile()&&st.nlink===1&&st.size===e.bytes&&st.size<=cap,'Copy preflight');
  ancestors(dest);const fd=fs.openSync(dest,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,e.mode);
  try{const got=transfer(file,cap,chunk=>{let p=0;while(p<chunk.length){const n=fs.writeSync(fd,chunk,p,chunk.length-p);need(n>0,'Short write');p+=n;}});need(got.bytes===e.bytes&&got.sha256===e.sha256,'Copy source bytes');fs.fchmodSync(fd,e.mode);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function verifyClosure(files,io,limits) {
  let total=0;const seen=new Set();
  for(const f of files){ref(f);need(!seen.has(f.file),'Duplicate closure path');seen.add(f.file);const st=io.stat(f.file);need(st.isFile()&&!st.isSymbolicLink()&&st.nlink===1&&st.size<=limits.maxFileBytes,'Closure file cap');total+=st.size;need(total<=limits.maxInputBytes,'Closure aggregate cap');need(io.digest(f.file,limits.maxFileBytes)===f.sha256,'Closure bytes changed');}
}
function boundSources(appRoot,limits) {
  let count=0,bytes=0;
  function visit(file,recurse){ancestors(file);const st=fs.lstatSync(file);need(!st.isSymbolicLink(),'Source symlink');need(++count<=limits.maxEntries,'Source entry cap');
    if(st.isDirectory()){need(recurse,'Unexpected source directory');for(const name of listDirectory(file,limits.maxEntries-count))visit(file+'/'+name,true);}
    else{need(st.isFile()&&st.nlink===1&&st.size<=limits.maxFileBytes,'Source file cap');bytes+=st.size;need(bytes<=limits.maxInputBytes,'Source aggregate cap');}
  }
  for(const name of listDirectory(appRoot,limits.maxEntries)) {
    if(['src','scripts','native'].includes(name))visit(appRoot+'/'+name,true);
    else if(/^(package(?:-lock)?\.json|.*config\.(?:json|js|ts)|\.eslintrc.*)$/.test(name))visit(appRoot+'/'+name,false);
  }
  for(const name of listDirectory(appRoot+'/build',limits.maxEntries))if(!['release-evidence','rust-release-readiness.json'].includes(name))visit(appRoot+'/build/'+name,true);
}

function pinned(refValue, io,cap=META_CAP) {ref(refValue);const bytes=io.read(refValue.file,cap);need(digest(bytes)===refValue.sha256,'Pinned input changed');return bytes;}
function pinnedJSON(value,io) {return parseJSON(pinned(value,io));}
function immutableInputs(r,io) {
  need(io.sourceHash(r.limits)===r.appSourceSha256,'App source changed');
  const raw=io.read(io.appRoot+'/build/rust-release-readiness.json',META_CAP);need(digest(raw)===r.releaseReadinessSha256,'Readiness changed');
  const audit=parseJSON(raw);need(audit.schema===1&&['pending','ready'].includes(audit.status),'Unknown audit');
  for(const tool of Object.values(r.tools)) {io.digest(tool.file,r.limits.maxFileBytes)===tool.sha256 || need(false,'Tool bytes changed');const closure=pinnedJSON(tool.closure,io);exact(closure,['schema','kind','files']);need(closure.schema===1&&closure.kind==='reviewed-tool-closure'&&Array.isArray(closure.files)&&closure.files.length>0&&closure.files.length<=r.limits.maxEntries,'Explicit tool closure');verifyClosure(closure.files,io,r.limits);need(closure.files.some(f=>f.file===tool.file&&f.sha256===tool.sha256),'Tool absent from closure');}
  for(const t of r.signTargets)if(t.entitlements)pinned(t.entitlements,io,65536);
  return audit;
}
function admission(options,io) {
  const reference={file:options.review,sha256:options['review-sha256']};const r=validateReview(pinnedJSON(reference,io));immutableInputs(r,io);
  const inventory=pinnedJSON(r.inventory,io);const checked=validateInventory(inventory,r);const plan=commandPlan(r,r.inventory.sha256);
  const provenance=pinnedJSON(r.provenance,io);
  exact(provenance,['schema','kind','appSourceSha256','dependencyClosureSha256','compiledPayloadSha256','inventorySha256','buildReceipt']);
  need(provenance.schema===1&&provenance.kind==='compiled-candidate-input-provenance'&&provenance.appSourceSha256===r.appSourceSha256&&provenance.inventorySha256===r.inventory.sha256,'Compiled source provenance');
  const payload=checked.entries.filter(e=>e.root==='payload');need(provenance.compiledPayloadSha256===objectHash(payload),'Compiled payload provenance');
  const receipt=pinnedJSON(provenance.buildReceipt,io);
  exact(receipt,['schema','kind','appSourceSha256','dependencyClosure','compiledPayloadSha256','status']);
  need(receipt.schema===1&&receipt.kind==='compiled-app-inputs'&&receipt.status==='built'&&receipt.appSourceSha256===r.appSourceSha256&&receipt.compiledPayloadSha256===provenance.compiledPayloadSha256,'Build identity');
  const dependencies=pinnedJSON(receipt.dependencyClosure,io);need(receipt.dependencyClosure.sha256===provenance.dependencyClosureSha256,'Dependency closure hash');
  exact(dependencies,['schema','kind','files']);need(dependencies.schema===1&&dependencies.kind==='compiled-app-dependency-closure'&&Array.isArray(dependencies.files)&&dependencies.files.length<=r.limits.maxEntries&&dependencies.files.length>0,'Dependency closure');verifyClosure(dependencies.files,io,r.limits);
  const approval=pinnedJSON(r.executionApproval,io);
  exact(approval,['schema','kind','planSha256','scratch','ownerReceipt','status']);need(approval.schema===1&&approval.kind==='candidate-preparation-execution-approval'&&approval.status==='reviewed'&&approval.planSha256===objectHash(plan)&&approval.scratch===r.scratch,'Exact command plan approval');ref(approval.ownerReceipt); const owner=pinnedJSON(approval.ownerReceipt,io); exact(owner,['schema','kind','planSha256','scratch','ownerId','detachArgv','status']); need(owner.schema===1&&owner.kind==='candidate-mount-owner'&&owner.status==='armed'&&owner.planSha256===objectHash(plan)&&owner.scratch===r.scratch&&typeof owner.ownerId==='string'&&/^[a-f0-9]{32}$/.test(owner.ownerId)&&canonical(owner.detachArgv)===canonical(plan.detach.argv),'Explicit mount cleanup owner');
  return {r,checked,plan,reference,approval};
}
function makeIO(appRoot=APP) {
  return {appRoot,read:readFile,digest:fileDigest,sourceHash:limits=>{boundSources(appRoot,limits); return contract.sourceHash(appRoot);},
    owned:ownedDirectory,
    free(p){const s=fs.statfsSync(p);return s.bavail*s.bsize;},
    create(root){ancestors(root);fs.mkdirSync(root,{mode:0o700});for(const n of ['work','image','home','tmp','command-home','command-tmp','evidence'])fs.mkdirSync(root+'/'+n,{mode:0o700});},
    write(file,value){ancestors(file);const bytes=Buffer.from(canonical(value)+'\n');need(bytes.length<=META_CAP,'Evidence cap');fs.writeFileSync(file,bytes,{flag:'wx',mode:0o600});},
    inspect(file,e){ancestors(file);const s=fs.lstatSync(file);if(e.type!=='symlink')need((s.mode&0o7777)===e.mode,'Input mode');if(e.type==='directory')need(s.isDirectory()&&!s.isSymbolicLink(),'Input directory');else if(e.type==='symlink')need(s.isSymbolicLink()&&fs.readlinkSync(file)===e.target,'Input link');else need(s.isFile()&&s.nlink===1&&s.size===e.bytes,'Input file');return identity(s);},
    copy(file,dest,e,limit){ancestors(dest);if(e.type==='directory'){fs.mkdirSync(dest,{mode:0o755});return;}if(e.type==='symlink'){fs.symlinkSync(e.target,dest);return;}
      // Hash/read before exclusive output creation; per-file and aggregate review caps precede this allocation.
      copyFile(file,dest,e,limit);},
    mkdir(p){ancestors(p);fs.mkdirSync(p,{mode:0o755});},
    // Bounded lstat walk of an input root; never descends through a symlink.
    walk(root,cap){ancestors(root);const s=fs.lstatSync(root);need(s.isDirectory()&&!s.isSymbolicLink(),'Input root directory');const out=[];
      const visit=(dir,rel)=>{for(const name of listDirectory(dir,cap-out.length)){const child=rel?rel+'/'+name:name;need(out.length<cap,'Input entry cap');out.push(child);const c=fs.lstatSync(dir+'/'+name);if(c.isDirectory()&&!c.isSymbolicLink())visit(dir+'/'+name,child);}};
      visit(root,'');return out;},
    stage(resources,r){contract.assertNoRetired(resources);return contract.validateStage(resources+'/sas-core/arm64',{coreCommit:r.coreCommit,childCommit:r.childCommit,importer:r.importerArtifact==='present'?'shipped':'retired'},{packaged:true});},
    metadata:(resources,r)=>{boundSources(appRoot,r.limits);return helper.validate(appRoot,resources,true);},
    safety:(ready,binding)=>smoke.assertSafetyReview(appRoot,ready,binding,(f)=>readFile(f,META_CAP)),
    stat:p=>fs.lstatSync(p),
  };
}
function validatePreparedResources(resources,r,io) {const stage=io.stage(resources,r);need(stage.core.commit===r.coreCommit&&stage.hostChild.commit===r.childCommit,'Native pins');need(sameDescriptor(io.metadata(resources,r),r.metadataHelper),'Signed helper identity');}
function scanBundle(root,limits,io) {
  // Concrete IO inventory is independent of the signing receipt, bounded before file reads.
  const entries=[];let total=0;
  function walk(dir,rel='') {
    const list=listDirectory(dir,limits.maxEntries-entries.length).map(name=>({name}));
    for(const item of list.sort((a,b)=>cmp(a.name,b.name))) {
      const name=rel?rel+'/'+item.name:item.name,p=dir+'/'+item.name,s=fs.lstatSync(p);const mode=s.mode&0o7777;
      if(s.isDirectory()&&!s.isSymbolicLink()){entries.push({path:name,type:'directory',mode,bytes:0,sha256:null,target:null});walk(p,name);}
      else if(s.isSymbolicLink()){const target=fs.readlinkSync(p);need(!path.isAbsolute(target)&&within(root,path.resolve(path.dirname(p),target)),'Output link escape');entries.push({path:name,type:'symlink',mode:LINK_MODE,bytes:Buffer.byteLength(target),sha256:digest(target),target});}
      else {need(s.isFile()&&s.nlink===1&&s.size<=limits.maxFileBytes,'Output file bound');total+=s.size;need(total<=limits.maxScratchBytes,'Output byte cap');entries.push({path:name,type:'file',mode,bytes:s.size,sha256:io.digest(p,limits.maxFileBytes),target:null});}
    }
  }
  ancestors(root);need(fs.lstatSync(root).isDirectory()&&!fs.lstatSync(root).isSymbolicLink(),'Real bundle root');walk(root);return entries.sort((a,b)=>cmp(a.path,b.path));
}
// Every path in an input root must be an inventory source or one of its ancestors: nothing is silently left behind.
function assertListedInputs(r,checked,io) {
  let budget=r.limits.maxEntries;
  for(const [name,root] of Object.entries(r.roots)) {
    const allowed=new Set();for(const e of checked.entries)if(e.root===name)for(let s=e.source;s!=='.';s=path.posix.dirname(s))allowed.add(s);
    const found=io.walk(root,budget);need(Array.isArray(found)&&found.length<=budget,'Input entry cap');budget-=found.length;
    for(const rel of found){relative(rel);need(allowed.has(rel),'Unlisted input '+name+': '+rel);}
  }
}
function prepare(options,io=makeIO()) {
  const a=admission(options,io),{r,checked,plan}=a,p=layout(r);need(io.free('/private/tmp')>=r.limits.minFreeBytes+r.limits.maxScratchBytes,'Preparation capacity');
  // Every source identity/byte is inspected before creating the output root.
  for(const root of Object.values(r.roots))io.owned(root);
  assertListedInputs(r,checked,io);
  const identities=new Map();for(const e of checked.entries){const f=r.roots[e.root]+'/'+e.source;identities.set(f,io.inspect(f,e));if(e.type==='file')need(io.digest(f,r.limits.maxFileBytes)===e.sha256,'Input digest');}
  const dirs=new Set();for(const e of checked.entries){for(let d=path.posix.dirname(e.destination);d!=='.';d=path.posix.dirname(d))dirs.add(d);if(e.type==='directory')dirs.add(e.destination);}
  need(dirs.size+checked.entries.filter(e=>e.type!=='directory').length<=r.limits.maxEntries,'Projected entry cap');
  io.create(r.scratch);io.mkdir(p.work);
  for(const d of [...dirs].sort((a,b)=>a.split('/').length-b.split('/').length||cmp(a,b)))io.mkdir(p.work+'/'+d);
  for(const e of checked.entries.filter(e=>e.type!=='directory').sort((a,b)=>Number(a.type==='symlink')-Number(b.type==='symlink')||cmp(a.destination,b.destination))) {
    need(io.free(r.scratch)>=r.limits.minFreeBytes,'Copy capacity');const f=r.roots[e.root]+'/'+e.source;need(io.inspect(f,e)===identities.get(f),'Input identity drift');io.copy(f,p.work+'/'+e.destination,e,r.limits.maxFileBytes);need(io.inspect(f,e)===identities.get(f),'Post-copy drift');
  }
  validatePreparedResources(p.work+'/Contents/Resources',r,io);immutableInputs(r,io);
  io.write(p.evidence+'/command-plan.json',plan);
  const result={schema:1,kind:'candidate-preparation-staged',status:'staged',...DISPOSITION,review:a.reference,planSha256:objectHash(plan),inventorySha256:r.inventory.sha256};
  io.write(p.evidence+'/staged.json',result);return result;
}
function commandReceipt(v,expected,io,planSha256,toolSha256) {
  exact(v,['id','argv','cwd','environmentSha256','identity','elapsedMs','exitCode','signal','cleanup','log']);
  need(v.id===expected.id&&canonical(v.argv)===canonical(expected.argv)&&v.cwd===expected.cwd&&v.environmentSha256===objectHash(expected.env),'Command identity mismatch');
  exact(v.identity,['pid','startToken','executableSha256']); uint(v.identity.pid,2**31-1);need(v.identity.pid>0&&typeof v.identity.startToken==='string'&&/^[0-9:.-]{1,128}$/.test(v.identity.startToken)&&v.identity.executableSha256===toolSha256,'Executable process identity');
  uint(v.elapsedMs,expected.seconds*1000);need(v.exitCode===0&&v.signal===null,'Command did not succeed');
  exact(v.cleanup,['status','receipt']);need(v.cleanup.status==='verified','Process cleanup missing');
  ref(v.cleanup.receipt);ref(v.log);need(within(expected.cwd+'/evidence',v.cleanup.receipt.file)&&within(expected.cwd+'/evidence',v.log.file),'Command receipts outside owned evidence');
  const cleanup=pinnedJSON(v.cleanup.receipt,io);exact(cleanup,['schema','kind','planSha256','commandId','identity','descendants','status']);
  need(cleanup.schema===1&&cleanup.kind==='candidate-command-cleanup'&&cleanup.planSha256===planSha256&&cleanup.commandId===expected.id&&canonical(cleanup.identity)===canonical(v.identity)&&cleanup.descendants==='none'&&cleanup.status==='verified','Cleanup command binding');
  pinned(v.log,io,expected.logBytes);
}
function derivedInventory(entries,checked,r) {
  need(Array.isArray(entries)&&entries.length<=r.limits.maxEntries,'Signed inventory bound');const map=new Map();
  for(const e of entries){exact(e,['path','type','mode','bytes','sha256','target']);relative(e.path); uint(e.bytes,r.limits.maxFileBytes); need(['file','directory','symlink'].includes(e.type),'Signed entry type'); need(e.type==='file'?HASH.test(e.sha256)&&e.target===null&&[0o600,0o644,0o755].includes(e.mode):e.type==='directory'?e.mode===0o755&&e.bytes===0&&e.sha256===null&&e.target===null:e.mode===LINK_MODE&&typeof e.target==='string'&&Buffer.byteLength(e.target)===e.bytes&&digest(e.target)===e.sha256,'Signed entry identity');need(!map.has(e.path),'Duplicate signed path');map.set(e.path,e);}
  const mutable=new Set(['Contents/Info.plist',...r.signTargets.filter(t=>t.kind==='file').map(t=>t.path)]);
  const seals=new Set(r.signTargets.filter(t=>t.kind==='bundle').flatMap(t=>{const prefix=t.path==='.'?'Contents':t.path.endsWith('.app')?t.path+'/Contents':t.path;return [prefix+'/_CodeSignature',prefix+'/_CodeSignature/CodeResources'];}));
  for(const e of checked.entries){const actual=map.get(e.destination);need(actual,'Missing signed input');if(mutable.has(e.destination))need(actual.type==='file'&&actual.mode===e.mode,'Changed signing target type');else need(canonical(actual)===canonical({path:e.destination,type:e.type,mode:e.mode,bytes:e.bytes,sha256:e.sha256,target:e.target}),'Unexpected signed mutation');}
  const known=new Set(checked.entries.map(e=>e.destination));for(const e of checked.entries)for(let d=path.posix.dirname(e.destination);d!=='.';d=path.posix.dirname(d))known.add(d);
  for(const e of entries)need(known.has(e.path)||seals.has(e.path),'Unexpected signed output');
}
async function finalize(options,io=makeIO()) {
  const a=admission(options,io),{r,plan,checked}=a,p=layout(r);
  io.owned(r.scratch);io.owned(p.evidence);
  const staged=parseJSON(io.read(p.evidence+'/staged.json',META_CAP));need(canonical(staged)===canonical({schema:1,kind:'candidate-preparation-staged',status:'staged',...DISPOSITION,review:a.reference,planSha256:objectHash(plan),inventorySha256:r.inventory.sha256}),'Staged identity');
  need(objectHash(parseJSON(io.read(p.evidence+'/command-plan.json',META_CAP)))===objectHash(plan),'Plan changed');
  const er={file:options['execution-receipt'],sha256:options['execution-receipt-sha256']};ref(er);need(within(p.evidence,er.file),'Execution receipt outside owned evidence');const receipt=pinnedJSON(er,io);
  exact(receipt,['schema','kind','reviewSha256','planSha256','commands','signedInventory','artifactSha256','mount']);
  need(receipt.schema===1&&receipt.kind==='candidate-preparation-execution'&&receipt.reviewSha256===a.reference.sha256&&receipt.planSha256===objectHash(plan),'Execution identity');
  need(Array.isArray(receipt.commands)&&receipt.commands.length===plan.commands.length,'Incomplete command sequence');receipt.commands.forEach((v,i)=>commandReceipt(v,plan.commands[i],io,objectHash(plan),Object.values(r.tools).find(t=>t.file===plan.commands[i].argv[0]).sha256));
  exact(receipt.mount,['state','readOnly','device','mountpoint','artifactSha256','ownerReceipt','cleanup']);
  const mount=receipt.mount;need(mount.state==='mounted'&&mount.readOnly===true&&typeof mount.device==='string'&&/^\/dev\/disk\d+(?:s\d+)*$/.test(mount.device)&&mount.mountpoint===p.image&&mount.artifactSha256===receipt.artifactSha256,'Mount state mismatch');
  need(canonical(mount.ownerReceipt)===canonical(a.approval.ownerReceipt),'Mount owner not approved');pinned(mount.ownerReceipt,io);
  exact(mount.cleanup,['status','requiredArgv','ownerReceipt']);need(mount.cleanup.status==='pending-owned'&&canonical(mount.cleanup.requiredArgv)===canonical(plan.detach.argv)&&canonical(mount.cleanup.ownerReceipt)===canonical(mount.ownerReceipt),'Mount cleanup ownership missing');
  const st=io.stat(p.image);need(st.isDirectory()&&!st.isSymbolicLink()&&st.dev!==io.stat(r.scratch).dev,'No mounted filesystem');
  ref(receipt.signedInventory);need(within(p.evidence,receipt.signedInventory.file),'Signed inventory outside owned evidence');const signed=pinnedJSON(receipt.signedInventory,io);exact(signed,['schema','kind','entries']);need(signed.schema===1&&signed.kind==='candidate-signed-inventory','Signed inventory schema');derivedInventory(signed.entries,checked,r);
  const scan=io.scan||((q)=>scanBundle(q,r.limits,io));need(canonical(scan(p.work))===canonical(signed.entries)&&canonical(scan(p.app))===canonical(signed.entries),'Signed/mounted bytes differ');
  need(HASH.test(receipt.artifactSha256)&&io.digest(p.artifact,r.limits.maxScratchBytes)===receipt.artifactSha256,'DMG digest');
  validatePreparedResources(p.app+'/Contents/Resources',r,io);immutableInputs(r,io);
  // Existing consumer inventory format, not our own replacement hash.
  const inventorySha256=await (io.inventory||require('./release-publication').bundleInventory)(p.app);
  need(HASH.test(inventorySha256),'Consumer inventory hash');
  need(canonical(scan(p.work))===canonical(signed.entries)&&canonical(scan(p.app))===canonical(signed.entries)&&io.digest(p.artifact,r.limits.maxScratchBytes)===receipt.artifactSha256,'Postflight signed-byte drift');
  const post=io.stat(p.image);need(post.dev===st.dev&&post.ino===st.ino&&post.isDirectory()&&!post.isSymbolicLink(),'Postflight mount drift');
  const result={schema:1,kind:'candidate-preparation-manifest',status:'prepared',...DISPOSITION,review:a.reference,executionReceipt:er,planSha256:objectHash(plan),app:p.app,artifact:p.artifact,artifactSha256:receipt.artifactSha256,inventorySha256,metadataHelper:r.metadataHelper,mountCleanup:mount.cleanup};
  io.write(p.evidence+'/prepared.json',result);return result;
}
async function bindSmoke(options,io=makeIO()) {
  const preparedRef={file:options.prepared,sha256:options['prepared-sha256']},prepared=pinnedJSON(preparedRef,io);
  exact(prepared,['schema','kind','status','releaseEligible','publicationReady','auditDisposition','review','executionReceipt','planSha256','app','artifact','artifactSha256','inventorySha256','metadataHelper','mountCleanup']);
  need(prepared.schema===1&&prepared.kind==='candidate-preparation-manifest'&&prepared.status==='prepared'&&prepared.releaseEligible===false&&prepared.publicationReady===false&&prepared.auditDisposition==='not-assessed','Non-release prepared manifest');
  // Re-run every finalization check without overwriting prior evidence.
  let current;const verifyIO={...io,write:(file,value)=>{need(file.endsWith('/prepared.json'),'Unexpected verification write');current=value;}};
  await finalize({review:prepared.review.file,'review-sha256':prepared.review.sha256,'execution-receipt':prepared.executionReceipt.file,'execution-receipt-sha256':prepared.executionReceipt.sha256},verifyIO);
  need(canonical(current)===canonical(prepared),'Prepared candidate drift');
  const r=validateReview(pinnedJSON(prepared.review,io)),safety=pinnedJSON({file:options['safety-reference'],sha256:options['safety-reference-sha256']},io);
  exact(safety,['file','sha256']);need(/^release-evidence\/[\w.-]+\.json$/.test(safety.file)&&HASH.test(safety.sha256),'Safety reference');
  const result=consumer.validateReview({schema:1,kind:'candidate-rehearsal-review',scope:r.scope,scratch:r.scratch,app:prepared.app,artifact:prepared.artifact,appSourceSha256:r.appSourceSha256,coreCommit:r.coreCommit,childCommit:r.childCommit,artifactSha256:prepared.artifactSha256,inventorySha256:prepared.inventorySha256,metadataHelper:prepared.metadataHelper,importerArtifact:r.importerArtifact,releaseReadinessSha256:r.releaseReadinessSha256,smokeSandbox:safety});
  io.safety({evidence:{smokeSandbox:safety}},result);immutableInputs(r,io);
  io.write(layout(r).evidence+'/rehearsal-review.json',result);return result;
}
module.exports={validateReview,validateInventory,commandPlan,parseArgs,canonical,objectHash,layout,makeIO,readFile,fileDigest,copyFile,parseJSON,boundSources,prepare,finalize,bindSmoke,derivedInventory,commandReceipt,scanBundle,assertListedInputs};
if(require.main===module){Promise.resolve().then(()=>{const o=parseArgs(process.argv.slice(2));return o.phase==='prepare'?prepare(o):o.phase==='finalize'?finalize(o):bindSmoke(o);}).then(v=>process.stdout.write(canonical(v)+'\n')).catch(e=>{console.error(e.message);process.exitCode=1;});}
