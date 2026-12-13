'use strict';
// Private inherited pipe only. No effects, logs, process queries or network on import.
function protocol(nonce,pid){
 if(!/^[a-f0-9]{64}$/.test(nonce)||!Number.isSafeInteger(pid)||pid<2)throw Error('Invalid supervisor identity');
 let phase='initial',appPid,exit,poisoned=false;
 const fail=()=>{poisoned=true;throw Error('Supervisor protocol mismatch');};
 return {accept(m){
  if(poisoned||!m||typeof m!=='object'||Array.isArray(m))return fail();
  const extra={ready:['pgid','sid','executable'],started:['appPid'],'app-exit':['appPid','returnCode','exitCode','signalNumber']}[m.kind];
  if(!extra)return fail();
  const keys=['schema','kind','nonce','pid',...extra].sort();
  if(JSON.stringify(Object.keys(m).sort())!==JSON.stringify(keys)||m.schema!==1||m.nonce!==nonce||m.pid!==pid)return fail();
  if(m.kind==='ready'){
   if(phase!=='initial'||m.pgid!==pid||m.sid!==pid||typeof m.executable!=='string'||!m.executable.startsWith('/')||/[\r\n\0]/.test(m.executable))return fail();
   phase='ready';
  }else if(m.kind==='started'){
   if(phase!=='ready'||!Number.isSafeInteger(m.appPid)||m.appPid<2||m.appPid===pid)return fail();
   appPid=m.appPid;phase='started';
  }else{
   if(phase!=='started'||m.appPid!==appPid||!Number.isInteger(m.returnCode)||m.returnCode < -127||m.returnCode>255)return fail();
   if(m.returnCode<0 ? (m.exitCode!==null||m.signalNumber!==-m.returnCode) : (m.exitCode!==m.returnCode||m.signalNumber!==null))return fail();
   exit={appPid,returnCode:m.returnCode,exitCode:m.exitCode,signalNumber:m.signalNumber};phase='exited';
  }
  return m;
 },get appExit(){return exit?{...exit}:null;}};
}
module.exports={protocol};
