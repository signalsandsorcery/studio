'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {machClass,evaluate,controls}=require('../release-smoke-response-controls');
const good={result:{status:0,signal:null},witness:true,unchanged:true};
for(const [code,expected] of [[0,'success'],[1100,'not-privileged'],[1102,'unknown-service'],[5,'unclassified']])test(`SDK return ${code}: ${expected}`,()=>assert.equal(machClass(code),expected));
test('UNKNOWN_SERVICE positive cannot count as denial; only exact1100 accepted',()=>{const x={...good,kind:'mach',expected:'denial',payload:{kind:'mach',phase:'bootstrap_look_up',code:1102}};assert.equal(evaluate(x),false);x.payload.code=1100;assert.equal(evaluate(x),true);x.payload.code=1110;assert.equal(evaluate(x),false);x.payload.code=1102;x.expected='absent';assert.equal(evaluate(x),true);});
test('prelookup witness and unchanged owned state mandatory even for SIGKILL',()=>{const x={...good,kind:'mach',expected:'kill',result:{status:null,signal:'SIGKILL'}};assert.ok(evaluate(x));assert.equal(evaluate({...x,witness:false}),false);assert.equal(evaluate({...x,unchanged:false}),false);assert.equal(evaluate({...x,result:{status:137,signal:null}}),false);});
test('file errno must be exact open operation, exit1, unchanged target',()=>{const x={...good,kind:'create',expected:'errno',result:{status:1,signal:null},payload:{kind:'create',phase:'open',outcome:'oserror',errno:1}};assert.ok(evaluate(x));for(const phase of ['write','read','startup'])assert.equal(evaluate({...x,payload:{...x.payload,phase}}),false);assert.equal(evaluate({...x,unchanged:false}),false);assert.equal(evaluate({...x,payload:{...x.payload,errno:2}}),false);});
test('unreviewed control cannot reach subprocess',()=>{assert.throws(()=>controls({run:()=>{throw Error('must not run');}}),/gate/);});
test('adapter bootstrap wait terminates immediately on reported app-exit',async()=>{const {waitAck}=require('../release-headless-smoke');let reads=0,pauses=0;await assert.rejects(waitAck({contract:{ack:'/unused'}},new AbortController().signal,{assertRunning(){throw Error('Supervised app exited: returnCode=-9');}},{read(){reads++;},pause:async()=>{pauses++;}}),/returnCode=-9/);assert.equal(reads,0);assert.equal(pauses,0);});
test('adapter detects exit on next acknowledgement poll, not timeout',async()=>{const {waitAck}=require('../release-headless-smoke');let checks=0,pauses=0;await assert.rejects(waitAck({contract:{ack:'/unused'}},new AbortController().signal,{assertRunning(){if(++checks===2)throw Error('app-exit');}},{read(){throw Object.assign(Error('missing'),{code:'ENOENT'});},pause:async()=>{pauses++;}}),/app-exit/);assert.equal(pauses,1);});
test('Python file helper catches only exact operation errno with preoperation marker (mocked)',()=>{const {execFileSync}=require('node:child_process'),path=require('node:path');const script=`import runpy,sys,errno\nfrom unittest.mock import Mock,patch,MagicMock\nf=runpy.run_path(sys.argv[1])['perform'];g=f.__globals__;w=Mock();handle=MagicMock();w.open.return_value=handle\nwith patch.object(g['os'],'fsync'),patch.object(g['os'],'open',side_effect=PermissionError(errno.EPERM,'denied')):\n r,s=f('read','/owned/mock',w,b'seed');assert s==1 and r['phase']=='open' and r['errno']==1;w.open.assert_called_once_with('x');handle.__enter__.return_value.write.assert_called_once_with('before-operation\\n')\nwith patch.object(g['os'],'fsync'),patch.object(g['os'],'open',return_value=91),patch.object(g['os'],'read',side_effect=PermissionError(errno.EPERM,'denied')),patch.object(g['os'],'close'):\n r,s=f('read','/owned/mock',w,b'seed');assert s==1 and r['phase']=='read'\nprint('mock-file-ok')\n`;assert.match(execFileSync('/usr/bin/python3',['-c',script,path.join(__dirname,'../release-smoke-response-helper.py')],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',PYTHONDONTWRITEBYTECODE:'1'},timeout:5000}),/mock-file-ok/);});

test('mocked control plan never performs real-broker positive and gates them on owned denial pair',()=>{
 const fs=require('node:fs'),path=require('node:path');let root;const calls=[];
 try{
 const report=controls({reviewed:true,run:(command,args)=>{
  assert.equal(command,'/usr/bin/sandbox-exec');const [id,kind,selection,label]=args.slice(-4);root='/private/tmp/sas-response-controls-'+id;calls.push({kind,selection});
  fs.writeFileSync(root+'/runtime/witness/'+label,'before-operation\n');
  if(kind==='mach')return {status:0,signal:null,stdout:JSON.stringify({kind,phase:'bootstrap_look_up',code:1102}),stderr:''};
  if(selection==='allowed'){
   if(kind==='create')fs.writeFileSync(root+'/runtime/new-'+label,'OWNED RESPONSE CONTROL\n');
   return {status:0,signal:null,stdout:JSON.stringify({kind,phase:kind==='read'?'read':'write',outcome:'success'}),stderr:''};
  }
  const profile=fs.readFileSync(args[1],'utf8');
  if(profile.includes('(subpath "'+root+'/denied") (subpath "/System/Volumes/Data'+root+'/denied") (with send-signal SIGKILL)'))return {status:null,signal:'SIGKILL',stdout:'',stderr:''};
  return {status:1,signal:null,stdout:JSON.stringify({kind,phase:'open',outcome:'oserror',errno:1}),stderr:''};
 }});
 assert.equal(report.status,'failed');assert.ok(!calls.some(c=>['agent','daemon'].includes(c.selection)));assert.ok(report.results.some(r=>r.kind==='mach'&&r.denyOwnedMach&&!r.passed));
 }finally{if(root)fs.rmSync(root,{recursive:true,force:true});}
});
test('external parent validates denied directory ownership, private mode and canonical nonlink',()=>{
 const {validateOwnedDirectories}=require('../release-smoke-response-controls');const root='/private/tmp/sas-response-controls-'+'a'.repeat(32),seen=[];
 const safe={isSymbolicLink:()=>false,isDirectory:()=>true,uid:77,mode:0o700};const io={lstatSync:p=>{seen.push(p);return safe;},realpathSync:p=>p};validateOwnedDirectories(root,io,77);assert.ok(seen.includes(root+'/denied'));
 for(const bad of [{uid:78},{mode:0o755},{isSymbolicLink:()=>true},{isDirectory:()=>false}])assert.throws(()=>validateOwnedDirectories(root,{...io,lstatSync:()=>({...safe,...bad})},77),/Unsafe/);
 assert.throws(()=>validateOwnedDirectories(root,{...io,realpathSync:()=>'/wrong'},77),/Unsafe/);
});
test('confined helper never stats denied: first access is witnessed exact open',()=>{
 const {execFileSync}=require('node:child_process'),path=require('node:path');
 const script=`import runpy,sys,errno,io,types\nfrom unittest.mock import Mock,MagicMock,patch\nf=runpy.run_path(sys.argv[1])['main'];g=f.__globals__;ident='a'*32;root='/private/tmp/sas-response-controls-'+ident;events=[]\ndef guard(p):\n assert '/denied' not in str(p),str(p)\n events.append('preflight:'+str(p))\n return types.SimpleNamespace(st_uid=77,st_mode=0o700)\ndef open_target(p,*args):\n assert events[-1]=='witness';assert p==root+'/denied/seed';events.append('denied-open');raise PermissionError(errno.EPERM,'denied')\nhandle=MagicMock();handle.__enter__.return_value.write.side_effect=lambda s:events.append('witness')\nP=g['pathlib'].Path\nwith patch.object(g['sys'],'argv',['helper','--parent-reviewed-response-control',ident,'read','denied','case1']),patch.dict(g['os'].environ,{'HOME':root+'/runtime'}),patch.object(g['os'],'getuid',return_value=77),patch.object(P,'lstat',guard),patch.object(P,'is_symlink',lambda p:False if guard(p) else False),patch.object(P,'is_dir',lambda p:True if guard(p) else True),patch.object(P,'resolve',lambda p:p if guard(p) else p),patch.object(P,'open',return_value=handle),patch.object(g['os'],'fsync'),patch.object(g['os'],'open',side_effect=open_target),patch.object(g['sys'],'stdout',io.StringIO()):\n try:f()\n except SystemExit as e:assert e.code==1\nassert events[-2:]==['witness','denied-open'];print('preflight-regression-ok')\n`;
 assert.match(execFileSync('/usr/bin/python3',['-c',script,path.join(__dirname,'../release-smoke-response-helper.py')],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',PYTHONDONTWRITEBYTECODE:'1'},timeout:5000}),/preflight-regression-ok/);
});
