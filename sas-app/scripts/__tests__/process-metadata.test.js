const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const c = require('../rust-release-contract');
const h = require('../process-metadata-artifact');
const { buildHelper } = require('../build-process-metadata');
const f = require('./fixtures/process-metadata');
const owned=[];
afterEach(()=>{for(const p of owned.splice(0))fs.rmSync(p,{recursive:true,force:true});});
function fixture(){const app=fs.mkdtempSync(path.join(os.tmpdir(),'helper-mock-'));owned.push(app);f.inputs(app);return {app,resources:path.join(app,'resources')};}
function runner(onCompile=()=>{}){return (cmd,args)=>{
 if(args.includes('--find'))return '/mock/clang';if(args.includes('--show-sdk-path'))return '/mock/sdk';
 if(args.includes('--show-sdk-version'))return '26.0';if(args.includes('--show-sdk-build-version'))return 'mockSDK';if(args.includes('--version'))return 'mockclang';
 assert.equal(cmd,'/mock/clang');assert.ok(args.includes('-mmacosx-version-min=11.0'));assert.ok(args.includes('-Werror'));
 f.write(args.at(-1),f.binary());onCompile(args);return '';
};}
function build(app,run=runner()){return buildHelper(app,{run,platform:'darwin',arch:'arm64',assertIdle(){}});}
test('mock build records source/compiler/SDK, verifies destination and stages complete arm64 helper',()=>{const {app,resources}=fixture();const result=build(app);assert.equal(result.relativePath,h.RELATIVE);assert.deepEqual(h.validate(app,resources),result);const m=c.readJson(path.join(resources,'release-smoke/arm64/staged-from.json'));assert.equal(m.compilerVersion,'mockclang');assert.equal(m.deploymentTarget,'11.0');assert.equal(m.sdkBuild,'mockSDK');assert.deepEqual(fs.readdirSync(path.join(resources,'release-smoke')),['arm64']);});
for(const mode of ['interrupted','changed-source','wrong-arch','oversize'])test(`${mode} invalidates any prior complete stage`,()=>{const {app,resources}=fixture();build(app);const run=runner(args=>{if(mode==='interrupted')throw new Error('interrupted');if(mode==='changed-source')fs.appendFileSync(path.join(app,h.INPUTS[0]),'changed');if(mode==='wrong-arch'){const b=f.binary();b.writeUInt32LE(0x01000007,4);f.write(args.at(-1),b);}if(mode==='oversize')fs.appendFileSync(args.at(-1),Buffer.alloc(1024*1024));});assert.throws(()=>build(app,run));assert.equal(fs.existsSync(path.join(resources,'release-smoke/arm64/staged-from.json')),false);assert.deepEqual(fs.readdirSync(path.join(resources,'release-smoke')),['arm64']);});
for(const mode of ['altered','mode','symlink','extra','stale-source','stale-build','partial','wrong-arch'])test(`artifact rejects ${mode}`,()=>{const {app,resources}=fixture();build(app);const dir=path.join(resources,'release-smoke/arm64'),file=path.join(dir,h.NAME);
 if(mode==='altered')fs.appendFileSync(file,'changed');if(mode==='mode')fs.chmodSync(file,0o644);if(mode==='symlink'){fs.unlinkSync(file);fs.symlinkSync(path.join(app,h.INPUTS[0]),file);}if(mode==='extra')f.write(path.join(dir,'other'),'extra');if(mode==='stale-source')fs.appendFileSync(path.join(app,h.INPUTS[0]),'changed');if(mode==='stale-build')fs.appendFileSync(path.join(app,'scripts/build-process-metadata.js'),'changed');if(mode==='partial')fs.unlinkSync(path.join(dir,'staged-from.json'));if(mode==='wrong-arch'){const b=f.binary();b.writeUInt32LE(0x01000007,4);f.write(file,b);}
 assert.throws(()=>h.validate(app,resources));});
test('signed receipt binds changed bytes to unchanged unsigned stage and rejects tamper',()=>{const {app,resources}=fixture();build(app);const dir=path.join(resources,'release-smoke/arm64'),file=path.join(dir,h.NAME),m=c.readJson(path.join(dir,'staged-from.json'));fs.appendFileSync(file,'signed');f.write(path.join(dir,'packaged-helper.json'),{schema:1,protocol:1,stageReceiptSha256:c.sha256(c.regular(path.join(dir,'staged-from.json'))),unsignedSha256:m.unsignedSha256,sha256:c.sha256(c.regular(file))});assert.notEqual(h.validate(app,resources,true).sha256,m.unsignedSha256);fs.appendFileSync(file,'tamper');assert.throws(()=>h.validate(app,resources,true),/bytes differ/);});
test('source readiness hash includes helper source and license',()=>{const {app}=fixture();const before=c.sourceHash(app);fs.appendFileSync(path.join(app,h.INPUTS[1]),'changed');assert.notEqual(c.sourceHash(app),before);});
test('active-app refusal prevents all commands',()=>{const {app}=fixture();let calls=0;assert.throws(()=>buildHelper(app,{platform:'darwin',arch:'arm64',assertIdle(){throw new Error('active');},run(){calls++;}}),/active/);assert.equal(calls,0);});

test('privilege bits are refused from inspected metadata without depending on filesystem retaining setuid',()=>{const {app,resources}=fixture();build(app);const file=path.join(resources,h.RELATIVE);const st=fs.lstatSync(file);for(const bits of [0o4000,0o2000])assert.throws(()=>h.binary(file,()=>({...st,mode:st.mode|bits,isFile:()=>true,isSymbolicLink:()=>false})),/Unsafe/);});
test('stale compiler recipe and signed stage substitution fail closed',()=>{const {app,resources}=fixture();build(app);const dir=path.join(resources,'release-smoke/arm64'),file=path.join(dir,'staged-from.json'),m=c.readJson(file);m.args.splice(0,2,'-arch','x86_64');f.write(file,m);assert.throws(()=>h.validate(app,resources),/Stale/);build(app);f.write(path.join(dir,'packaged-helper.json'),{schema:1,protocol:1,stageReceiptSha256:'a'.repeat(64),unsignedSha256:m.unsignedSha256,sha256:m.unsignedSha256});assert.throws(()=>h.validate(app,resources,true),/Stale signed/);});
test('compiler environment excludes injected build and loader inputs',()=>{const {app}=fixture();let calls=0;const mock=runner();build(app,(cmd,args,options)=>{calls++;assert.deepEqual(Object.keys(options.env).sort(),['HOME','LANG','PATH','TMPDIR']);assert.equal(options.env.HOME,options.env.TMPDIR);return mock(cmd,args);});assert.equal(calls,6);});
test('helper accepts system dependencies but rejects editor exceptions and extra entitlements',()=>{
 const signing=require('../release-native-signing');const {app,resources}=fixture();build(app);const file=path.join(resources,h.RELATIVE);
 const run=(cmd,args)=>cmd==='codesign'?(args.includes('--entitlements')?'<plist/>':args.includes('--verify')?'':'TeamIdentifier=PD2P7M9P57\nflags=0x10000(runtime)'):cmd==='plutil'?'{}':cmd==='otool'?`${file}:\n /usr/lib/libSystem.B.dylib (compatibility version 1)` : '';
 signing.inspectNative(file,run);
 assert.throws(()=>signing.inspectNative(file,(cmd,args)=>cmd==='otool'?`${file}:\n @loader_path/libsummoner_editor.dylib (compatibility version 1)`:run(cmd,args)),/Unapproved/);
 assert.throws(()=>signing.inspectNative(file,(cmd,args)=>cmd==='plutil'?'{"com.apple.security.cs.disable-library-validation":true}':run(cmd,args)),/entitlement/);
 assert.throws(()=>signing.inspectNative(file,()=>{throw new Error('inspection failed');}),/inspection failed/);
});
test('#583: the editor dylib is approved under either child output name, with its own install name only',()=>{
 const signing=require('../release-native-signing');const dir=fs.mkdtempSync(path.join(os.tmpdir(),'editor-dylib-'));owned.push(dir);
 const dylib=name=>{const file=path.join(dir,name);f.write(file,f.binary());return file;};
 const run=(file,id)=>(cmd,args)=>cmd==='codesign'?(args.includes('--entitlements')?'':args.includes('--verify')?'':'TeamIdentifier=PD2P7M9P57\nflags=0x10000(runtime)'):cmd==='otool'?`${file}:\n ${id} (compatibility version 1)\n /usr/lib/libSystem.B.dylib (compatibility version 1)`:'';
 const now=dylib('libsummoner_editor.dylib');
 signing.inspectNative(now,run(now,'@rpath/libsummoner_editor.dylib'));
 assert.throws(()=>signing.inspectNative(now,run(now,'@rpath/libsas_hc_editor.dylib')),/Unapproved/);
 const old=dylib('libsas_hc_editor.dylib');
 signing.inspectNative(old,run(old,'@rpath/libsas_hc_editor.dylib'));
 assert.throws(()=>signing.inspectNative(old,run(old,'@rpath/libsummoner_editor.dylib')),/Unapproved/);
 const other=dylib('libother.dylib');
 assert.throws(()=>signing.inspectNative(other,run(other,'@rpath/libother.dylib')),/Unapproved/);
});
test('release native stage automatically builds helper and propagates its failure',async()=>{
 const {ReleaseManager}=require('../release');const old=c.assertReadiness;c.assertReadiness=()=>({});
 try{const m=new ReleaseManager();const calls=[];m.exec=cmd=>{calls.push(cmd);if(cmd.includes('build-process-metadata'))throw new Error('helper failed');};await assert.rejects(m.buildRustEngine(),/helper failed/);assert.deepEqual(calls,['node scripts/build-native-core.js --release','node scripts/build-process-metadata.js']);}finally{c.assertReadiness=old;}
});
test('package inventory includes only helper and stage receipt with a narrow custom-signing exclusion',()=>{
 const pkg=require('../../package.json');const entry=pkg.build.extraResources.find(x=>x.to==='release-smoke/arm64');assert.deepEqual(entry,{from:'resources/release-smoke/arm64',to:'release-smoke/arm64',filter:[h.NAME,'staged-from.json']});assert.ok(pkg.build.mac.signIgnore.includes('release-smoke/arm64/owned-process-metadata$'));
});
test('signing and inspection runner bound timeout/output and reject timeout or signal',()=>{
 const {command}=require('../release-native-signing');
 for(const [cmd,args,deadline] of [['codesign',['--force'],60000],['codesign',['--verify'],10000],['otool',['-L'],10000]]){
  assert.throws(()=>command(cmd,args,undefined,(actual,argv,options)=>{assert.equal(actual,cmd);assert.deepEqual(argv,args);assert.equal(options.timeout,deadline);assert.equal(options.maxBuffer,1048576);assert.equal(options.killSignal,'SIGKILL');return {status:null,signal:'SIGKILL',error:Object.assign(new Error('timeout'),{code:'ETIMEDOUT'})};}),/failed/);
 }
 assert.throws(()=>command('codesign',[],undefined,()=>({status:0,signal:'SIGKILL'})),/failed/);
});
test('helper signing timeout writes no complete helper or Rust packaged receipt',()=>{
 const signing=require('../release-native-signing'),{app,resources}=fixture();build(app);
 const coreDir=path.join(resources,'sas-core/arm64');for(const name of c.NATIVE_FILES)f.write(path.join(coreDir,name),f.binary());
 const old=c.assertReleaseResources;c.assertReleaseResources=()=>({});
 try{
  const run=(cmd,args)=>{const file=args.at(-1);if(cmd==='codesign'&&args.includes('--force')&&path.basename(file)===h.NAME)throw Object.assign(new Error('helper timeout'),{code:'ETIMEDOUT'});if(cmd==='codesign')return args.includes('--entitlements')?'<plist/>':args.includes('--verify')?'':'TeamIdentifier=PD2P7M9P57\nflags=0x10000(runtime)';if(cmd==='plutil')return JSON.stringify(current=== 'sas-host-child'?signing.CHILD_ENTITLEMENTS:{});if(cmd==='otool')return `${file}:\n /usr/lib/libSystem.B.dylib (compatibility version 1)`;return '';};
  let current='';const inspect=(cmd,args)=>{if(cmd==='codesign')current=path.basename(args.at(-1));return run(cmd,args);};
  assert.throws(()=>signing.signNativeResources(app,resources,inspect),/helper timeout/);
  assert.equal(fs.existsSync(path.join(resources,'release-smoke/arm64/packaged-helper.json')),false);
  assert.equal(fs.existsSync(path.join(coreDir,'packaged-native.json')),false);
 }finally{c.assertReleaseResources=old;}
});
