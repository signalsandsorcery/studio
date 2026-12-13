'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {diagnosticProfile}=require('./release-smoke-diagnostic-policy');
const {portsFor}=require('./release-smoke-policy');
// Local SDK bootstrap.h, pinned in sdk-primary.json. This names return codes,
// not a guarantee that Seatbelt returns NOT_PRIVILEGED rather than UNKNOWN_SERVICE.
function machClass(code){return code===1100?'not-privileged':code===1102?'unknown-service':code===0?'success':'unclassified';}
function evaluate({kind,expected,result,witness,unchanged,payload}){
 if(!witness||!unchanged||result.error)return false;
 if(expected==='kill')return result.signal==='SIGKILL'&&result.status===null;
 if(result.signal)return false;
 if(kind==='mach')return result.status===0&&payload?.kind==='mach'&&payload.phase==='bootstrap_look_up'&&
   (expected==='absent'?machClass(payload.code)==='unknown-service':expected==='denial'&&machClass(payload.code)==='not-privileged');
 if(expected==='success')return result.status===0&&payload?.kind===kind&&payload.outcome==='success'&&payload.phase===(kind==='read'?'read':'write');
 return expected==='errno'&&result.status===1&&payload?.kind===kind&&payload.outcome==='oserror'&&payload.phase==='open'&&[1,13].includes(payload.errno);
}
function validateOwnedDirectories(root,io=fs,uid=process.getuid()){
 if(!/^\/private\/tmp\/sas-response-controls-[a-f0-9]{32}$/.test(root))throw Error('Invalid owned control root');
 for(const directory of [root,root+'/runtime',root+'/denied',root+'/runtime/witness']){
  const st=io.lstatSync(directory);
  if(st.isSymbolicLink()||!st.isDirectory()||st.uid!==uid||(st.mode&0o077)||io.realpathSync(directory)!==directory)throw Error('Unsafe external owned directory');
 }
}
function controls({reviewed=false,run=spawnSync}={}){
 if(!reviewed||process.platform!=='darwin')throw Error('Explicit reviewed response-controls gate required');
 const id=crypto.randomBytes(16).toString('hex'),root=`/private/tmp/sas-response-controls-${id}`,runtime=root+'/runtime',denied=root+'/denied';
 fs.mkdirSync(root,{mode:0o700});for(const p of [runtime,denied,runtime+'/witness',runtime+'/tmp'])fs.mkdirSync(p,{mode:0o700});
 const seed='OWNED RESPONSE CONTROL\n';for(const d of [runtime,denied])fs.writeFileSync(d+'/seed',seed,{flag:'wx',mode:0o600});
 const helper=root+'/helper.py';fs.writeFileSync(helper,fs.readFileSync(path.join(__dirname,'release-smoke-response-helper.py')),{flag:'wx',mode:0o400});
 const results=[],profiles={};let sequence=0;
 function check(variant,kind,selection,expected,denyOwnedMach=false){
  const label='case'+(++sequence),witness=runtime+'/witness/'+label;
  const sig=expected==='kill'?' (with send-signal SIGKILL)':'';
  let profile=diagnosticProfile({runtime,realHome:os.userInfo().homedir,ports:portsFor(21843)},variant);
  // Append ONLY additional OWNED negative targets; all real protected denies stay.
  if(kind!=='mach')profile+=`\n(deny file-read* file-write* (subpath ${JSON.stringify(denied)}) (subpath ${JSON.stringify('/System/Volumes/Data'+denied)})${variant==='baseline'?' (with send-signal SIGKILL)':''})\n`;
  if(denyOwnedMach)profile+=`\n(deny mach-lookup (global-name "org.sas.ownedcontrol.f${id}")${sig})\n`;
  const file=root+'/'+label+'.sb';fs.writeFileSync(file,profile,{flag:'wx',mode:0o400});profiles[label]=crypto.createHash('sha256').update(profile).digest('hex');
  const target=(selection==='allowed'?runtime:denied)+'/new-'+label;
  if(fs.existsSync(target))throw Error('Fresh target required');
  validateOwnedDirectories(root); // External parent only: never ask confined helper to stat denied.
  const result=run('/usr/bin/sandbox-exec',['-f',file,'/usr/bin/python3',helper,'--parent-reviewed-response-control',id,kind,selection,label],{env:{PATH:'/usr/bin:/bin',HOME:runtime,CFFIXED_USER_HOME:runtime,TMPDIR:runtime+'/tmp',PYTHONDONTWRITEBYTECODE:'1'},cwd:runtime,encoding:'utf8',timeout:5000,maxBuffer:16384});
  const marked=fs.existsSync(witness)&&fs.readFileSync(witness,'utf8')==='before-operation\n';let payload=null;try{payload=JSON.parse(result.stdout);}catch{}
  const seedsUnchanged=[runtime,denied].every(d=>fs.readFileSync(d+'/seed','utf8')===seed);
  const targetCorrect=kind!=='create'||(expected==='success'?fs.existsSync(target)&&fs.readFileSync(target,'utf8')===seed:!fs.existsSync(target));
  const passed=evaluate({kind,expected,result,witness:marked,unchanged:seedsUnchanged&&targetCorrect,payload});
  results.push({label,variant,kind,selection,expected,denyOwnedMach,status:result.status,signal:result.signal,error:result.error?.message,stdout:result.stdout,stderr:result.stderr,witness:marked,seedsUnchanged,targetCorrect,passed});
  return passed;
 }
 // Positive must succeed before its matching negative is attempted.
 for(const variant of ['baseline','protected-file-eperm'])for(const kind of ['read','create']){
  if(check(variant,kind,'allowed','success'))check(variant,kind,'denied',variant==='baseline'?'kill':'errno');
 }
 for(const variant of ['baseline','mach-eperm']){
  if(check(variant,'mach','absent','absent')){
   const expected=variant==='baseline'?'kill':'denial';
   // Same owned absent name, additionally denied: UNKNOWN_SERVICE now must FAIL.
   if(check(variant,'mach','absent',expected,true)){
    check(variant,'mach','agent',expected);check(variant,'mach','daemon',expected);
   }
  }
 }
 const report={candidateStatus:'BLOCKED',kind:'owned-response-diagnostic-controls',root,profiles,results,status:results.length===16&&results.every(r=>r.passed)?'controls-passed':'failed',limits:['No real broker positive','No preference API','Return code alone is not syscall attribution','No Electron or candidate proof']};
 fs.writeFileSync(root+'/results.json',JSON.stringify(report,null,2),{flag:'wx',mode:0o600});return report;
}
module.exports={machClass,evaluate,validateOwnedDirectories,controls};
if(require.main===module){try{const r=controls({reviewed:process.argv.length===3&&process.argv[2]==='--parent-reviewed-response-controls'});console.log(JSON.stringify(r,null,2));if(r.status!=='controls-passed')process.exitCode=1;}catch(e){console.error(e.message);process.exitCode=1;}}
