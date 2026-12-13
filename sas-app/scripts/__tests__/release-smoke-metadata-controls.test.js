'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const audit=require('../release-smoke-metadata-audit');
const {CASES,validateResult,validateWitnesses,deadlineQuery,verifyCleanup,observeOperation,run}=require('../release-smoke-metadata-controls');
const pythonToolchain=require('../release-smoke-python-identity');
const pythonIdentity=pythonToolchain.manifest;
const identityHash='c77cfb3bd8e5cb42545b1fad882b95bb6d4ae0f13d10197f51bd206935ccb7a7';
const uid=process.getuid(),helper='/private/tmp/fixture/runtime/owned-process-metadata',python=pythonIdentity.executable.path;
const row=(pid,ppid=100,executable=python)=>({pid,ppid,pgid:100,uid,realUid:uid,startSec:123456,startUsec:123,executable});
const expected={parent:101,group:100,helper,uid,python};
function response(operation,records,pid=110){const observer=row(pid,101,helper);return {pid,status:0,signal:null,timedOut:false,stderr:'',stdout:JSON.stringify({schema:1,operation,status:'ok',observer,records:operation==='owned-group'?[...records,observer]:records})};}
function fixture(){return {schema:1,parent:101,group:100,child:102,uid,python:pythonIdentity.launcher.path,pythonIdentitySha256:identityHash,helper,childExit:0,childExitWitness:{pid:102,parent:101,returnCode:0,method:'Popen.wait',afterRunCount:6},childReady:{pid:102,pgid:100,ports:[21843,21870]},runs:[
 {...response('pid',[row(101)]),label:'parent-pid'},
 {...response('pid',[row(102,101)]),label:'child-pid'},
 {...response('owned-group',[row(100,99),row(101),row(102,101)]),label:'owned-group'},
 ...[21843,21870].map(port=>({label:'listener-'+port,status:0,signal:null,timedOut:false,stdout:'102\n',stderr:''})),
 {label:'invalid-pid',status:2,signal:null,timedOut:false,stdout:'',stderr:'INVALID_ARGUMENT\n'},
 ...[21843,21870].map(port=>({label:'absent-listener-'+port,status:1,signal:null,error:null,timedOut:false,stdout:'',stderr:''})),
]};}
test('native entry requires exact explicit review gate before filesystem/process work',async()=>{
 await assert.rejects(run([]),/parent-reviewed/);
 await assert.rejects(run(['--check-only','a'.repeat(32),'b'.repeat(64),'c'.repeat(64)]),/parent-reviewed/);
});
test('pure complete eight-case result requires both owned listeners and stable parent/child identities',()=>{
 assert.deepEqual(validateResult(fixture(),101,100,helper,pythonIdentity),{cases:8,passed:8});
});
for(const defect of ['birth','observerPID','observerParent','observerUID','duplicate','missingSelf','foreignGroup','partial','unknownKey'])test('full observer/group rejects '+defect,()=>{
 const input=response('owned-group',[row(101),row(102,101)]),r=JSON.parse(input.stdout);
 if(defect==='birth')r.records.at(-1).startUsec++;
 if(defect==='observerPID')r.observer.pid++;
 if(defect==='observerParent')r.observer.ppid=102;
 if(defect==='observerUID')r.observer.realUid++;
 if(defect==='duplicate')r.records.push({...r.records[0]});
 if(defect==='missingSelf')r.records.pop();
 if(defect==='foreignGroup')r.records[0].pgid=200;
 if(defect==='partial')delete r.observer.executable;
 if(defect==='unknownKey')r.observer.extra=true;
 input.stdout=JSON.stringify(r);
 assert.throws(()=>audit.inspect(input,{...expected,operation:'owned-group'}));
});
test('only this full observer record is removed; another inspector is preserved and fixture rejects unexpected member',()=>{
 const other=row(111,101,helper),input=response('owned-group',[row(101),other]);
 const rows=audit.inspect(input,{...expected,operation:'owned-group'});
 assert.ok(rows.some(r=>r.pid===111));assert.ok(!rows.some(r=>r.pid===110));
 const f=fixture(),r=JSON.parse(f.runs[2].stdout);r.records.push(other);f.runs[2].stdout=JSON.stringify(r);
 assert.throws(()=>validateResult(f,101,100,helper,pythonIdentity),/group member/);
});
for(const defect of ['error','childExit','missing','stderr','timeout','signal','unknownService','foreignListener','ambiguousListener','absentListener'])test('control cannot pass '+defect,()=>{
 const f=fixture();
 if(defect==='error')f.error='failed';
 if(defect==='childExit')f.childExit=-9;
 if(defect==='missing')f.runs.pop();
 if(defect==='stderr')f.runs[0].stderr='denied';
 if(defect==='timeout')f.runs[0].timedOut=true;
 if(defect==='signal')f.runs[0].signal=9;
 if(defect==='unknownService')f.runs[5].stderr='PID_UNAVAILABLE_UNWITNESSED\n';
 if(defect==='foreignListener')f.runs[3].stdout='199\n';
 if(defect==='ambiguousListener')f.runs[4].stdout='102\n199\n';
 if(defect==='absentListener'){f.runs[4].status=1;f.runs[4].stdout='';}
 assert.throws(()=>validateResult(f,101,100,helper,pythonIdentity));
});
test('PID response bound to target and helper output is bounded',()=>{
 const input=response('pid',[row(102,101)]);
 assert.throws(()=>audit.inspect(input,{...expected,operation:'pid',target:103}));
 assert.throws(()=>audit.inspect({...input,stdout:' '.repeat(65537)},{...expected,operation:'pid',target:102}));
});

for(const port of [21843,21870]) for(const [field,value] of [
 ['status',0],['status',2],['signal',9],['error','EPERM'],['error',undefined],['signal',undefined],
 ['timedOut',true],['stdout','199\n'],['stdout',' '],['stderr','denied'],['stderr','\n'],
]) test(`absent ${port} refuses ${field}=${String(value)}`,()=>{
 const f=fixture();f.runs.find(r=>r.label==='absent-listener-'+port)[field]=value;
 assert.throws(()=>validateResult(f,101,100,helper,pythonIdentity),/absence/);
});
for(const [field,value] of [['pid',199],['parent',199],['returnCode',-9],['method','lsof'],['afterRunCount',5]])test('absent controls require witnessed normal child exit: '+field,()=>{
 const f=fixture();f.childExitWitness[field]=value;
 assert.throws(()=>validateResult(f,101,100,helper,pythonIdentity),/exit witness/);
});
test('absence cases cannot precede positives and child-handle wait',()=>{
 const f=fixture();[f.runs[3],f.runs[6]]=[f.runs[6],f.runs[3]];
 assert.throws(()=>validateResult(f,101,100,helper,pythonIdentity),/reordered/);
 delete f.childExitWitness;assert.throws(()=>audit.absentListener(f.runs[3],undefined,102,101),/exit witness/);
});
test('persisted child-exit and each absent preoperation marker are independently required',()=>{
 const f=fixture(),markers={'child-exited':f.childExitWitness,'before-child':{parent:101}};
 for(const name of CASES)markers['before-'+name]={parent:101,label:name,...(name.startsWith('absent-listener-')?{childExitWitness:f.childExitWitness}:{})};
 const read=name=>{assert.ok(markers[name],name);return markers[name];};
 validateWitnesses(f,101,read);
 for(const name of ['child-exited','before-absent-listener-21843','before-absent-listener-21870']){
  const old=markers[name];delete markers[name];assert.throws(()=>validateWitnesses(f,101,read));markers[name]=old;
 }
 markers['before-absent-listener-21843'].childExitWitness={...f.childExitWitness,pid:199};
 assert.throws(()=>validateWitnesses(f,101,read),/lacked exit witness/);
});
test('mocked worker waits exact child handle and fsync-witness path before absent queries; abnormal exit never probes absence',()=>{
 const {execFileSync}=require('node:child_process'),path=require('node:path');
 const script=`import runpy,sys,io,json
from unittest.mock import patch,Mock,MagicMock
for outcome in [0,1,-9,'timeout','drift']:
 g=runpy.run_path(sys.argv[1]);m=g['main'].__globals__;events=[];writes={};calls=[]
 child=Mock(pid=1002);child.stdin=io.BytesIO();child.stdout=io.BytesIO(b'{"pid":1002,"pgid":1000,"ports":[21843,21870]}\\n');child.poll.return_value=None
 def waited(timeout):
  events.append('child-wait')
  if outcome=='timeout': raise m['subprocess'].TimeoutExpired('owned-child',timeout)
  return 0 if outcome=='drift' else outcome
 child.wait.side_effect=waited
 checks=[0]
 def verify(_):
  checks[0]+=1
  if outcome=='drift' and checks[0]==5: raise RuntimeError('Python identity hash drift after command')
 def spawn(argv,**kw):
  if argv[0]=='/usr/bin/python3': return child
  calls.append(argv);events.append('query:'+str(len(calls)))
  p=Mock(pid=1100+len(calls));p.poll.return_value=0;p.wait.return_value=1 if len(calls)>6 else 0;return p
 def write(p,value):
  events.append('witness:'+p.name);writes[p.name]=json.loads(json.dumps(value))
 with patch.dict(m,write=write,verify_python_identity=verify,read_ready=lambda _: b'{"pid":1002,"pgid":1000,"ports":[21843,21870]}'),patch.object(m['sys'],'argv',['worker','parent','/private/tmp/owned']),patch.multiple(m['os'],getpid=lambda:1001,getpgrp=lambda:1000,getuid=lambda:501,chdir=lambda *_:None),patch.object(m['select'],'select',return_value=([1],[],[])),patch.object(m['subprocess'],'Popen',side_effect=spawn),patch('builtins.open',return_value=MagicMock()),patch.object(m['pathlib'].Path,'read_bytes',return_value=b''):
  try: m['main']()
  except RuntimeError: assert outcome!=0
  else: assert outcome==0
 assert len(calls)==(1 if outcome=='drift' else 8 if outcome==0 else 6)
 if outcome==0:
  assert events.index('child-wait')<events.index('witness:child-exited.json')<events.index('witness:before-absent-listener-21843.json')<events.index('query:7')<events.index('witness:before-absent-listener-21870.json')<events.index('query:8')
  for port in [21843,21870]:
   assert writes['before-absent-listener-'+str(port)+'.json']['childExitWitness']==writes['child-exited.json']
  assert writes['worker-result.json']['childExit']==0
 else: assert 'child-exited.json' not in writes
print('mocked-child-exit-order-ok')
`;
 assert.match(execFileSync('/usr/bin/python3',['-c',script,path.join(__dirname,'../release-smoke-metadata-worker.py')],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',PYTHONDONTWRITEBYTECODE:'1'},timeout:5000}),/mocked-child-exit-order-ok/);
});
test('cleanup shares one deadline across supervisor wait, both samples and every synchronous query',async()=>{
 let now=0,closed=false,queries=0,gone=0;
 await verifyCleanup({closed:()=>closed,gone:()=>{gone++;now+=20;},knownPids:[100,101],queryPid:()=>{queries++;now+=10;return [];},deadline:500,now:()=>now,wait:async ms=>{now+=ms;closed=true;}});
 assert.equal(gone,2);assert.equal(queries,4);assert.ok(now<500);
});
for(const stage of ['close-wait','gone','known-pid','second-sample'])test('slow '+stage+' cannot yield cleanup success after deadline',async()=>{
 let now=0,round=0;
 await assert.rejects(verifyCleanup({closed:()=>stage!=='close-wait',gone:()=>{round++;if(stage==='gone'||stage==='second-sample'&&round===2)now=501;},knownPids:[100],queryPid:()=>{if(stage==='known-pid')now=501;return [];},deadline:500,now:()=>now,wait:async ms=>{now+=ms;}}),/deadline/);
});
test('scoped query passes decreasing remaining timeout and rejects late empty rc1 observations',()=>{
 let now=100;const timeouts=[];
 const q=deadlineQuery(()=>350,{now:()=>now,exec:(exe,args,options)=>{timeouts.push(options.timeout);assert.equal(options.killSignal,'SIGKILL');now+=100;return '';}});
 assert.deepEqual(q('-p',100),[]);assert.deepEqual(q('-g',100),[]);assert.deepEqual(timeouts,[250,150]);
 const late=deadlineQuery(()=>350,{now:()=>now,exec:(exe,args,options)=>{assert.equal(options.timeout,50);now=351;throw {status:1,stdout:'',stderr:''};}});
 assert.throws(()=>late('-p',100),/deadline/);
 let invoked=false;const expired=deadlineQuery(()=>350,{now:()=>351,exec:()=>{invoked=true;return '';}});
 assert.throws(()=>expired('-p',100),/deadline/);assert.equal(invoked,false);
});
test('mocked child-ready reader bounds partial lines, empty EOF, oversize and late readability',()=>{
 const {execFileSync}=require('node:child_process'),path=require('node:path');
 const script=`import runpy,sys
from unittest.mock import patch,Mock
m=runpy.run_path(sys.argv[1])['read_ready'].__globals__
def check(chunks,delays,error=None):
 clock=[0.0];timeouts=[];reads=[];stream=Mock();stream.fileno.return_value=99
 def selected(*args):
  timeouts.append(args[3]);clock[0]+=delays.pop(0);return ([99] if chunks else [],[],[])
 def read(fd,n):
  assert fd==99 and n<=4097;reads.append(n);return chunks.pop(0)
 with patch.object(m['time'],'monotonic',side_effect=lambda:clock[0]),patch.object(m['os'],'set_blocking') as nonblock,patch.object(m['os'],'read',side_effect=read),patch.object(m['select'],'select',side_effect=selected):
  try: value=m['read_ready'](stream)
  except RuntimeError as e: assert error and error in str(e),str(e)
  else: assert error is None and value==b'{"x":1}\\n'
  nonblock.assert_called_once_with(99,False)
 assert all(t>0 and t<=2 for t in timeouts)
 stream.readline.assert_not_called()
 return timeouts,reads
check([b'{"x":',b'1}\\n'],[.1,.1])
t,r=check([b'{'],[.1,1.9],'deadline');assert len(r)==1 and t[1]<t[0]
t,r=check([b'{"x":1}\\n'],[2.1],'deadline');assert not r
check([b''],[.1],'EOF')
check([b'x'*4097],[.1],'Oversized')
print('mocked-ready-deadlines-ok')
`;
 assert.match(execFileSync('/usr/bin/python3',['-c',script,path.join(__dirname,'../release-smoke-metadata-worker.py')],{encoding:'utf8',env:{PATH:'/usr/bin:/bin',PYTHONDONTWRITEBYTECODE:'1'},timeout:5000}),/mocked-ready-deadlines-ok/);
});
for(const queryResult of ['success','empty-rc1'])test('late operation '+queryResult+' is refused and separate cleanup still runs',async()=>{
 let now=0,deadline=20,accepted=false,cleanup=false;const timeouts=[];
 const q=deadlineQuery(()=>deadline,{now:()=>now,exec:(exe,args,options)=>{
  timeouts.push(options.timeout);now=21;
  if(queryResult==='empty-rc1')throw {status:1,stdout:'',stderr:''};
  return ' 100 99 100 Mon Nov 23 01:02:03 2026 /owned/parent\n';
 }});
 try{
  await assert.rejects(observeOperation({deadline,now:()=>now,step:()=>{q('-g',100);accepted=true;return {cases:8,passed:8};},wait:async()=>assert.fail('No poll after late query')}),/deadline/);
 }finally{
  deadline=now+5000;
  await verifyCleanup({deadline,now:()=>now,closed:()=>true,gone:()=>{},knownPids:[100],queryPid:()=>[],wait:async ms=>{now+=ms;}});cleanup=true;
 }
 assert.equal(accepted,false);assert.equal(cleanup,true);assert.deepEqual(timeouts,[20]);
});
test('successful result/witness validation crossing operation deadline cannot pass',async()=>{
 let now=0;
 await assert.rejects(observeOperation({deadline:20,now:()=>now,step:()=>{now=20;return {cases:8,passed:8};},wait:async()=>assert.fail('No retry')}),/operation deadline/);
});
test('operation poll waits only remaining time and refuses work after expiration',async()=>{
 let now=0,calls=0;const waits=[];
 await assert.rejects(observeOperation({deadline:23,now:()=>now,step:()=>{calls++;now=20;},wait:async ms=>{waits.push(ms);now+=ms;}}),/operation deadline/);
 assert.equal(calls,1);assert.deepEqual(waits,[3]);
});
test('operation accepts timely result and never grants fresh budget after a poll',async()=>{
 let now=0,calls=0;
 const result=await observeOperation({deadline:60,now:()=>now,step:()=>{calls++;return calls===2?{cases:8,passed:8}:undefined;},wait:async ms=>{now+=ms;}});
 assert.deepEqual(result,{cases:8,passed:8});assert.equal(now,50);assert.equal(calls,2);
});
test('late anchor query cannot authorize START; expired operation does not query',async()=>{
 let now=0,started=false,invoked=false;
 const anchor=deadlineQuery(()=>20,{now:()=>now,exec:()=>{now=21;return ' 100 99 100 Mon Nov 23 01:02:03 2026 /owned/parent\n';}});
 assert.throws(()=>{anchor('-p',100);started=true;},/deadline/);assert.equal(started,false);
 await assert.rejects(observeOperation({deadline:20,now:()=>now,step:()=>{invoked=true;return {};}}),/operation deadline/);assert.equal(invoked,false);
});

test('fixture expected Python executable comes only from frozen mapping, not helper/sys.executable output',()=>{
 const f=fixture();assert.deepEqual(validateResult(f,101,100,helper,pythonIdentity),{cases:8,passed:8});
 f.python=pythonIdentity.executable.path;
 assert.throws(()=>validateResult(f,101,100,helper,pythonIdentity),/launcher/);
});
for(const role of ['entrypoint','launcher','executable'])test('unreviewed Python '+role+' target or digest is refused',()=>{
 for(const field of ['path','sha256']){
  const changed=JSON.parse(JSON.stringify(pythonIdentity));changed[role][field]=field==='path'?'/arbitrary/observed/Python':'a'.repeat(64);
  assert.throws(()=>pythonToolchain.definition(changed),/Unreviewed/);
  assert.throws(()=>validateResult(fixture(),101,100,helper,changed),/Unreviewed/);
 }
});
for(const role of ['entrypoint','launcher','executable'])test('Python '+role+' hash drift after command is refused',()=>{
 let drift=false;const files=Object.fromEntries(['entrypoint','launcher','executable'].map(r=>[pythonIdentity[r].path,pythonIdentity[r].sha256]));
 const io={read:file=>Buffer.from(file),digest:b=>drift&&b.toString()===pythonIdentity[role].path?'0'.repeat(64):files[b.toString()]};
 assert.equal(pythonToolchain.verify(pythonIdentity,io),pythonIdentity);
 drift=true;assert.throws(()=>pythonToolchain.verify(pythonIdentity,io),/hash drift/);
});
test('launcher mapping does not weaken full observed child path/birth comparisons',()=>{
 for(const key of ['executable','startUsec']){
  const f=fixture(),r=JSON.parse(f.runs[1].stdout);r.records[0][key]=key==='executable'?'/arbitrary/Python':r.records[0][key]+1;f.runs[1].stdout=JSON.stringify(r);
  assert.throws(()=>validateResult(f,101,100,helper,pythonIdentity));
 }
 const f=fixture();f.pythonIdentitySha256='0'.repeat(64);assert.throws(()=>validateResult(f,101,100,helper,pythonIdentity),/manifest/);
 assert.throws(()=>validateResult(fixture(),101,100,helper),/Unreviewed/);
});
