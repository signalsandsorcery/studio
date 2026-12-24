/** @jest-environment node */
import * as fs from 'fs';
import * as path from 'path';
import { smokeFixture } from '../../__tests__/smoke-contract-fixture';
import { createOwnedMetadataInspector, decodeOwnedGroup, validateMetadataHelperFiles, type SmokeProcessIdentity, type MetadataRunResult } from '../owned-process-metadata';
import { notOnWindows } from '../../../test/helpers/not-on-windows';

const itOnMac = notOnWindows('the packaged smoke is a macOS tool');
jest.mock('fs', () => { const actual = jest.requireActual<typeof import('fs')>('fs'); return { ...actual, fstatSync: jest.fn(actual.fstatSync) }; });
let f: ReturnType<typeof smokeFixture>;
beforeEach(() => { f = smokeFixture(); });
afterEach(() => { jest.clearAllMocks(); f.dispose(); });
function fixture(): { app: SmokeProcessIdentity; observer: SmokeProcessIdentity; response: { schema: number; operation: string; status: string; observer: SmokeProcessIdentity; records: SmokeProcessIdentity[] }; expected: { appPid: number; appExecutable: string; uid: number; helperExecutable: string } } {
 const helperExecutable = `${f.contract.app}/Contents/Resources/${f.contract.metadataHelper.relativePath}`;
 const app = { pid: 1234, ppid: 4321, pgid: 4321, uid: f.contract.claim.uid, realUid: f.contract.claim.uid, startSec: 1, startUsec: 0, executable: f.contract.executable };
 const observer = { ...app, pid: 4567, ppid: app.pid, startSec: 2, executable: helperExecutable };
 return {app,observer,response:{schema:1,operation:'owned-group',status:'ok',observer,records:[app,{...observer}]},expected:{appPid:app.pid,appExecutable:app.executable,uid:app.uid,helperExecutable}};
}
itOnMac('filters only exact spawned observer, retaining another process with the same executable', () => {
 const x=fixture();const other={...x.observer,pid:4568,startUsec:1};x.response.records.push(other);
 expect(decodeOwnedGroup(Buffer.from(JSON.stringify(x.response)),4567,x.expected)).toEqual([x.app,other]);
});
test.each(['spawn PID','observer birth','observer path','observer parent','missing observer','duplicate PID','wrong uid','wrong group','unknown key','unsafe birth','bad microseconds','empty group','absence','wrong operation'])('refuses %s without empty-success', mode => {
 const x=fixture();let spawned=4567;
 switch(mode){
 case 'spawn PID': spawned=9;break;
 case 'observer birth':x.response.records[1].startUsec++;break;
 case 'observer path':x.observer.executable='/other';break;
 case 'observer parent':x.observer.ppid=9;break;
 case 'missing observer':x.response.records.pop();break;
 case 'duplicate PID':x.response.records.push({...x.app});break;
 case 'wrong uid':x.response.records[0].uid++;break;
 case 'wrong group':x.response.records[0].pgid++;break;
 case 'unknown key':Object.assign(x.response,{extra:true});break;
 case 'unsafe birth':x.app.startSec=Number.MAX_SAFE_INTEGER+1;break;
 case 'bad microseconds':x.app.startUsec=1000000;break;
 case 'empty group':x.response.records=[];break;
 case 'absence':x.response.status='absent';break;
 case 'wrong operation':x.response.operation='pid';break;
 }
 expect(()=>decodeOwnedGroup(Buffer.from(JSON.stringify(x.response)),spawned,x.expected)).toThrow('METADATA_REFUSED');
});
test.each([Buffer.from('{'),Buffer.from('{} trailing'),Buffer.from([0xff]),Buffer.alloc(65537)])('rejects malformed, non-UTF8 or oversized bytes',bytes=>{
 const x=fixture();expect(()=>decodeOwnedGroup(bytes,4567,x.expected)).toThrow('METADATA_REFUSED');
});
function inspector(): { inspect: ReturnType<typeof createOwnedMetadataInspector>; run: jest.Mock; x: ReturnType<typeof fixture> } {
 const x=fixture();const run=jest.fn(():MetadataRunResult=>({pid:4567,status:0,signal:null,stdout:Buffer.from(JSON.stringify(x.response)),stderr:Buffer.alloc(0)}));
 const inspect=createOwnedMetadataInspector({descriptor:f.contract.metadataHelper,resources:`${f.contract.app}/Contents/Resources`,appPid:x.app.pid,appExecutable:x.app.executable,uid:x.app.uid,home:f.contract.paths.home,tmp:f.contract.paths.tmp,cwd:f.contract.runtime},{verify:validateMetadataHelperFiles,run});
 return {inspect,run,x};
}
itOnMac('validates bytes before/after invocation, bounds environment, anchors app incarnation',()=>{
 const x=inspector();expect(x.inspect()).toHaveLength(1);expect(Object.keys(x.run.mock.calls[0][1]).sort()).toEqual(['CFFIXED_USER_HOME','HOME','LANG','PATH','TMPDIR']);
 x.x.app.startUsec++;expect(()=>x.inspect()).toThrow('METADATA_REFUSED');const calls=x.run.mock.calls.length;expect(()=>x.inspect()).toThrow();expect(x.run).toHaveBeenCalledTimes(calls);
});
itOnMac.each(['EPERM','timeout','stderr','signal','nonzero'])('inspection %s permanently revokes; no empty table or retries',mode=>{
 const x=inspector();x.run.mockReturnValueOnce({pid:4567,status:mode==='nonzero'?2:0,signal:mode==='signal'?'SIGKILL':null,error:mode==='EPERM'||mode==='timeout'?new Error(mode):undefined,stdout:Buffer.from(JSON.stringify(x.x.response)),stderr:Buffer.from(mode==='stderr'?'denied':'')});
 expect(()=>x.inspect()).toThrow('METADATA_REFUSED');expect(()=>x.inspect()).toThrow('METADATA_REFUSED');expect(x.run).toHaveBeenCalledTimes(1);
});
test('changed helper prevents invocation and post-invocation tamper revokes response',()=>{
 const x=inspector();const file=x.x.expected.helperExecutable;fs.appendFileSync(file,'tamper');expect(()=>x.inspect()).toThrow();expect(x.run).not.toHaveBeenCalled();
});
test('helper byte mutation during inspection prevents acceptance',()=>{
 const x=inspector();x.run.mockImplementationOnce(()=>{fs.appendFileSync(x.x.expected.helperExecutable,'changed');return {pid:4567,status:0,signal:null,stdout:Buffer.from(JSON.stringify(x.x.response)),stderr:Buffer.alloc(0)};});expect(()=>x.inspect()).toThrow();
});
test.each(['file symlink','directory symlink','nonexecutable','privilege bits','receipt bytes'])('file validation refuses %s',mode=>{
 const x=fixture();const file=x.expected.helperExecutable;
 if(mode==='file symlink'){fs.unlinkSync(file);fs.symlinkSync(path.join(path.dirname(file),'staged-from.json'),file);}
 if(mode==='directory symlink'){const dir=path.dirname(file);const moved=`${f.contract.control}/moved`;fs.renameSync(dir,moved);fs.symlinkSync(moved,dir);}
 if(mode==='nonexecutable')fs.chmodSync(file,0o644);
 if(mode==='privilege bits'){const st=fs.statSync(file);jest.mocked(fs.fstatSync).mockReturnValueOnce(Object.assign(st,{mode:st.mode|0o4000}));}
 if(mode==='receipt bytes')fs.appendFileSync(path.join(path.dirname(file),'staged-from.json'),'changed');
 expect(()=>validateMetadataHelperFiles(`${f.contract.app}/Contents/Resources`,f.contract.metadataHelper)).toThrow();
});
