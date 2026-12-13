'use strict';
// Independent fixture oracle, not the production TS decoder or a process inspector.
const path = require('node:path');
const check = (ok, why) => { if (!ok) throw Error(why); };
const keys = (v, wanted) => v && !Array.isArray(v) && JSON.stringify(Object.keys(v).sort()) === JSON.stringify(wanted.slice().sort());
const fields = ['pid','ppid','pgid','uid','realUid','startSec','startUsec','executable'];
function record(r) {
  check(keys(r, fields), 'Record shape');
  for (const k of fields.slice(0,-1)) check(Number.isSafeInteger(r[k]) && r[k] >= 0, 'Record integer');
  for (const k of ['pid','pgid']) check(r[k] > 1 && r[k] <= 2147483647, 'PID range');
  check(r.ppid <= 2147483647 && r.startSec > 0 && r.startUsec < 1000000, 'Birth/parent range');
  check(typeof r.executable === 'string' && r.executable.length < 4096 && path.isAbsolute(r.executable) && path.normalize(r.executable) === r.executable && !r.executable.includes('\0'), 'Executable path');
  return r;
}
const exact = (a,b) => fields.every(k => a[k] === b[k]);
function inspect(run, expected) {
  check(run.status === 0 && !run.signal && !run.timedOut && run.stderr === '', 'Helper did not succeed');
  check(typeof run.stdout === 'string' && Buffer.byteLength(run.stdout) <= 65536, 'Output bound');
  const r = JSON.parse(run.stdout);
  check(keys(r,['schema','operation','status','observer','records']) && r.schema === 1 && r.status === 'ok' && r.operation === expected.operation, 'Result shape');
  const observer = record(r.observer);
  check(observer.pid === run.pid && observer.ppid === expected.parent && observer.pgid === expected.group && observer.executable === expected.helper, 'Observer handle/caller/group/path');
  check(Array.isArray(r.records) && r.records.length > 0 && r.records.length < 1024, 'Records bound');
  r.records.forEach(record);
  check(new Set(r.records.map(x => x.pid)).size === r.records.length, 'Duplicate PID');
  for (const row of [...r.records, observer]) check(row.uid === expected.uid && row.realUid === expected.uid && row.pgid === expected.group, 'Foreign uid/group');
  if (r.operation === 'pid') {
    check(r.records.length === 1 && r.records[0].pid === expected.target, 'PID target');
    return r.records;
  }
  const self = r.records.find(x => x.pid === observer.pid);
  check(self && exact(self,observer), 'Observer full identity');
  const parent = r.records.find(x => x.pid === expected.parent);
  check(parent && parent.executable === expected.python, 'Parent identity');
  // Remove exactly this sampled invocation, never every helper executable/name.
  return r.records.filter(x => x !== self);
}
function listeners(run, childPid) {
  check(run.status === 0 && !run.signal && !run.timedOut && run.stderr === '', 'Listener query failed');
  check(typeof run.stdout === 'string' && /^\s*[1-9][0-9]*\s*$/.test(run.stdout) && Number(run.stdout.trim()) === childPid, 'Listener owner mismatch');
}
function absentListener(run, exit, childPid, parentPid) {
  check(keys(exit, ['pid','parent','returnCode','method','afterRunCount']) && exit.pid === childPid &&
    exit.parent === parentPid && exit.returnCode === 0 && exit.method === 'Popen.wait' && exit.afterRunCount === 6,
    'Missing exact normal child exit witness');
  check(run.status === 1 && run.signal === null && run.error === null && run.timedOut === false &&
    run.stdout === '' && run.stderr === '', 'Listener absence not explicitly observed');
}
module.exports = { inspect, listeners, absentListener, exact, record };
