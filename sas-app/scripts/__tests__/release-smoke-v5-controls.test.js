'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs');
const {profileFor,portsFor}=require('../release-smoke-policy');
const {diagnosticProfile}=require('../release-smoke-diagnostic-policy');
const {evaluate,v5Controls}=require('../release-smoke-v5-controls');
test('v5 is byte-identical to v4 with only protected-file SIGKILL response removed',()=>{
 const options={runtime:'/private/tmp/run',control:'/private/tmp/control',realHome:'/Users/test',ports:portsFor(21843)};
 const v4=diagnosticProfile(options,'baseline'),v5=profileFor(options),start=v4.indexOf('(deny file-read* file-write*'),end=v4.indexOf('\n;',start);
 assert.equal(v5,v4.slice(0,start)+v4.slice(start,end).replace(' (with send-signal SIGKILL)','')+v4.slice(end));
 assert.equal((v5.match(/with send-signal SIGKILL/g)||[]).length,1);assert.ok(v5.includes('(global-name "com.apple.cfprefsd.daemon") (with send-signal SIGKILL)'));
});
test('v5 requires EPERM1 at open, witness and unchanged sentinel; EACCES not accepted',()=>{
 const r={kind:'read',expected:'errno',result:{status:1,signal:null},witness:true,unchanged:true,payload:{kind:'read',phase:'open',outcome:'oserror',errno:1}};
 assert.ok(evaluate(r));for(const extra of [{witness:false},{unchanged:false},{payload:{...r.payload,errno:13}},{payload:{...r.payload,phase:'read'}},{result:{status:null,signal:'SIGKILL'}}])assert.equal(evaluate({...r,...extra}),false);
});
test('v5 mock all8 cases have positive witnesses, file EPERM and Mach SIGKILL only',()=>{
 let root;try{const report=v5Controls({reviewed:true,run:(cmd,args)=>{
  assert.equal(cmd,'/usr/bin/sandbox-exec');const [id,kind,selection,label]=args.slice(-4);root='/private/tmp/sas-response-controls-'+id;
  fs.writeFileSync(root+'/runtime/witness/'+label,'before-operation\n');
  const profile=fs.readFileSync(args[1],'utf8');const production=profile.slice(0,profile.indexOf('; Client'));assert.ok(!production.includes('SIGKILL'));
  if(kind==='mach'){
   if(selection!=='absent'||profile.includes('(global-name "org.sas.ownedcontrol.'))return {status:null,signal:'SIGKILL',stdout:'',stderr:''};
   return {status:0,signal:null,stdout:JSON.stringify({kind,phase:'bootstrap_look_up',code:1102}),stderr:''};
  }
  if(selection==='allowed'){
   if(kind==='create')fs.writeFileSync(root+'/runtime/new-'+label,'OWNED RESPONSE CONTROL\n');
   return {status:0,signal:null,stdout:JSON.stringify({kind,phase:kind==='read'?'read':'write',outcome:'success'}),stderr:''};
  }
  return {status:1,signal:null,stdout:JSON.stringify({kind,phase:'open',outcome:'oserror',errno:1}),stderr:''};
 }});assert.equal(report.status,'controls-passed');assert.equal(report.results.length,8);assert.ok(report.results.every(r=>r.witness&&r.seedsUnchanged&&r.targetCorrect));
 }finally{if(root)fs.rmSync(root,{recursive:true,force:true});}
});
test('v5 execution gated with no effects before explicit review',()=>assert.throws(()=>v5Controls({run:()=>assert.fail()}),/gate/));
