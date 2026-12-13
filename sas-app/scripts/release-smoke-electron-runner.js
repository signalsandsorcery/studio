'use strict';
// Source-review entry point; NO preference mode, no candidate receipt.
const fs=require('node:fs'),cp=require('node:child_process');
const {observer,query}=require('./release-smoke-electron-observer');
const {protocol}=require('./release-smoke-supervisor-protocol');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function stopController(input,nonce,termination){
 let stopped=false;
 return ()=>{if(stopped)return;stopped=true;if(!input.destroyed)input.end(termination==='eof'?'':`STOP ${nonce}\n`);};
}
async function main(){
 const [gate,id,operation,termination]=process.argv.slice(2);
 if(gate!=='--parent-reviewed-electron-fixture'||!/^[a-f0-9]{32}$/.test(id||'')||!['paths','storage','early-exit'].includes(operation)||!['stop','eof','repeat-stop'].includes(termination))throw Error('Exact reviewed fixture arguments required');
 const base=`/private/tmp/sas-electron-fixture-${id}`,runtime=`${base}/runtime`,control=`${base}/control`;
 for(const p of [base,runtime,control]){const s=fs.lstatSync(p);if(s.isSymbolicLink()||!s.isDirectory()||s.uid!==process.getuid()||(s.mode&0o077)||fs.realpathSync(p)!==p)throw Error('Unsafe fixture root');}
 const bundle=`${base}/OwnedFixture.app`,executable=`${bundle}/Contents/MacOS/Electron`;
 const plist=cp.execFileSync('/usr/libexec/PlistBuddy',['-c','Print :CFBundleIdentifier',`${bundle}/Contents/Info.plist`],{encoding:'utf8',timeout:2000}).trim();
 if(plist!==`org.sas.ownedfixture.f${id}`)throw Error('Owned bundle ID mismatch');
 const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8',HOME:`${runtime}/home`,CFFIXED_USER_HOME:`${runtime}/home`,TMPDIR:`${runtime}/tmp`,ELECTRON_USER_DATA_PATH:`${runtime}/userData`,SAS_REQUIRE_ISOLATED_HOME:'1',SAS_FIXTURE_REVIEWED:'1',SAS_FIXTURE_ID:id,SAS_FIXTURE_OPERATION:operation};
 require('./release-smoke-electron-fixture').specification(env);
 const nonce=require('node:crypto').randomBytes(32).toString('hex'),fd=fs.openSync(`${control}/process.log`,'wx',0o600);
 let child;try{child=cp.spawn('/usr/bin/sandbox-exec',['-f',`${control}/confined.sb`,'/usr/bin/python3',`${control}/supervisor.py`,nonce,executable,`--user-data-dir=${runtime}/userData`,`--disk-cache-dir=${runtime}/cache`],{cwd:runtime,env,detached:true,stdio:['pipe',fd,fd,'pipe']});}finally{fs.closeSync(fd);}
 let stopping=false,closed=false,buffer='',ready=false,appPid,problem,exit;
 const channelProtocol=protocol(nonce,child.pid);
 const watch=observer({supervisorPid:child.pid,parentPid:process.pid});
 const requestStop=stopController(child.stdin,nonce,termination);
 function stop(){stopping=true;requestStop();}
 function cancel(){problem=problem||Error('Cancelled');stop();}
 child.stdin.on('error',e=>{problem=problem||e;});child.on('error',e=>{problem=problem||e;});
 child.on('close',(code,signal)=>{closed=true;exit={code,signal};});
 process.on('SIGINT',cancel);process.on('SIGTERM',cancel);
 child.stdio[3].on('data',b=>{try{buffer+=b;if(buffer.length>16384)throw Error('Oversized handshake');while(buffer.includes('\n')){const i=buffer.indexOf('\n'),m=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1);channelProtocol.accept(m);if(m.kind==='ready'&&!ready&&!stopping&&m.pgid===child.pid&&m.sid===child.pid){watch.anchor();ready=true;child.stdin.write(`START ${nonce}\n`);}else if(m.kind==='started'&&ready&&!appPid&&Number.isSafeInteger(m.appPid)&&m.appPid>1){appPid=m.appPid;}else if(m.kind!=='app-exit')throw Error('Invalid handshake');}}catch(e){problem=e;stop();}});
 function witness(name){try{return fs.readFileSync(`${runtime}/witness/${name}`,'utf8')===`${id}\n`;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
 let operationObserved=false,cleanupVerified=false;
 try{
  const deadline=Date.now()+20000;
  while(Date.now()<deadline){
   if(problem)throw problem;if(closed)throw Error('Supervisor closed before operation observation');
   const appExit=channelProtocol.appExit;
   if(appExit&&(appExit.returnCode!==0||!witness('operation-returned')))throw Error(`App exited before positive completion: returnCode=${appExit.returnCode}`);
   if(appPid&&appExit&&witness('operation-returned')){
    watch.anchor();
    if(query('-p',appPid).length){await sleep(50);continue;}
    if(operation==='early-exit'){
     if(!witness('before-owned-child-spawn')||!witness('after-owned-child-spawn'))throw Error('Missing child-spawn witnesses');
     let m;try{m=JSON.parse(fs.readFileSync(`${runtime}/witness/child.json`,'utf8'));}catch(e){if(e.code==='ENOENT'||e instanceof SyntaxError){await sleep(50);continue;}throw e;}
     if(m.id!==id||m.pgid!==child.pid||m.sid!==child.pid)throw Error('Child marker mismatch');
     watch.orphan({childPid:m.pid,appPid});
    }
    operationObserved=true;break;
   }
   await sleep(50);
  }
  if(!operationObserved)throw Error('Operation deadline; missing positive witness');
 }catch(e){problem=problem||e;}
 finally{
  stop();if(termination==='repeat-stop'){stop();stop();}
  const deadline=Date.now()+5000;
  while(!closed&&Date.now()<deadline)await sleep(50);
  try{if(!closed)throw Error('Supervisor close deadline; cleanup unconfirmed');watch.gone();await sleep(100);watch.gone();cleanupVerified=true;}catch(e){problem=problem||e;}
  process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);
  fs.writeFileSync(`${control}/runner-observation.json`,JSON.stringify({candidateStatus:'BLOCKED',fixtureId:id,operation,termination,operationObserved,cleanupVerified,exit,appExit:channelProtocol.appExit,problem:problem?.message,observations:watch.observations},null,2),{flag:'wx',mode:0o600});
 }
 if(problem){console.error(problem.message);process.exitCode=1;}
 // Unexpected surviving supervisor: no PID fallback kill; bounded runner exits nonzero,
 // supervisor self-deadline remains250s. Parent must hold slot/cleanup until reconciled.
 if(!closed){child.unref();child.stdin.destroy();child.stdio[3].destroy();}
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={main,stopController};
