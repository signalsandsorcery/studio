#!/usr/bin/env node
'use strict';
// Opt-in OWNED CONTROLS ONLY. No Electron, production bundle, installed plugins, live data or network.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { portsFor, requireThat } = require('./release-smoke-policy');
// Legacy v4 controls stay historically pinned; use release-smoke-v5-controls.js for production v5.
const { diagnosticProfile } = require('./release-smoke-diagnostic-policy');
const profileFor = options => diagnosticProfile(options, 'baseline');
function machLookupSource() {
  // Resolve symbols/arguments first. The marker is the last I/O before the selected lookup.
  return `import ctypes,sys\nl=ctypes.CDLL('/usr/lib/libSystem.B.dylib')\nb=ctypes.c_uint.in_dll(l,'bootstrap_port')\np=ctypes.c_uint()\nf=l.bootstrap_look_up\nservice=sys.argv[2].encode()\nwith open(sys.argv[3],'x') as marker: marker.write('prelookup-ready\\n')\nif sys.argv[1]=='control': sys.exit(0)\nr=f(b.value,service,ctypes.byref(p))\nsys.exit(0 if r == 0 else 2)\n`;
}
function outsideWriteDenied(result, target, beforeExists, afterExists) {
  return !result.error && result.status === 1 && !result.signal && beforeExists === false && afterExists === false &&
    String(result.stderr || '').trim() === `mkdir: ${target}: Operation not permitted`;
}
function controls({ reviewed = false, run = spawnSync, platform = process.platform } = {}) {
  requireThat(reviewed && platform === 'darwin', 'Requires parent-reviewed native control run on macOS');
  const root = fs.mkdtempSync('/private/tmp/sas-smoke-controls-');
  const runtime = path.join(root, 'runtime'), denied = path.join(root, 'owned-sentinel');
  fs.mkdirSync(runtime); fs.mkdirSync(denied); fs.mkdirSync(path.join(runtime, 'tmp'));
  const sentinel = path.join(denied, 'data'); fs.writeFileSync(sentinel, 'OWNED CONTROL\n');
  const profile = profileFor({ runtime, realHome: os.userInfo().homedir, ports: portsFor(21843) }) +
    `\n(deny file-read* file-write* (subpath ${JSON.stringify(denied)}) (with send-signal SIGKILL))\n`;
  const profileFile = path.join(root, 'control.sb'); fs.writeFileSync(profileFile, profile);
  const env = { HOME: runtime, CFFIXED_USER_HOME: runtime, TMPDIR: path.join(runtime, 'tmp') + '/', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PYTHONDONTWRITEBYTECODE: '1' };
  const results = [];
  function check(name, command, args, confined, expected, witness) {
    const executable = confined ? '/usr/bin/sandbox-exec' : command;
    const argv = confined ? ['-f', profileFile, command, ...args] : args;
    const outsidePath = expected === 'EPERM' ? args[0] : null;
    const beforeExists = outsidePath ? fs.existsSync(outsidePath) : null;
    const r = run(executable, argv, { env, cwd: runtime, encoding: 'utf8', timeout: 10000 });
    const prelookupWitness = witness ? fs.existsSync(witness) && fs.readFileSync(witness, 'utf8') === 'prelookup-ready\n' : null;
    const afterExists = outsidePath ? fs.existsSync(outsidePath) : null;
    const passed = expected === 'EPERM' ? outsideWriteDenied(r, outsidePath, beforeExists, afterExists) :
      (!witness || prelookupWitness) && !r.error && (expected === 'SIGKILL' ? r.signal === 'SIGKILL' : r.status === expected && !r.signal);
    results.push({ name, prelookupWitness, ...(outsidePath ? { outsidePath, beforeExists, afterExists } : {}), command: [executable, ...argv], status: r.status, signal: r.signal, stderr: String(r.stderr || '').slice(0, 2000), passed });
  }
  check('positive-read-owned', '/bin/cat', [sentinel], false, 0);
  check('confined-read-denied', '/bin/cat', [sentinel], true, 'SIGKILL');
  check('confined-list-denied', '/bin/ls', [denied], true, 'SIGKILL');
  check('confined-write-denied', '/usr/bin/touch', [path.join(denied, 'bad')], true, 'SIGKILL');
  check('confined-scratch-write', '/usr/bin/touch', [path.join(runtime, 'good')], true, 0);
  check('outside-temp-denied', '/bin/mkdir', [path.join(root, 'scoped_dir.fixture')], true, 'EPERM');
  check('positive-descendant', '/bin/sh', ['-c', '/bin/cat "$1" & child=$!; wait "$child"', 'control', sentinel], false, 0);
  check('descendant-denied', '/bin/sh', ['-c', '/bin/cat "$1" & child=$!; wait "$child"', 'control', sentinel], true, 137);
  // Only bootstrap_look_up; no CFPreferences request and no live preference reads/writes.
  for (const service of ['com.apple.cfprefsd.agent', 'com.apple.cfprefsd.daemon']) {
    const source = machLookupSource();
    for (const [label, confined, mode, expected] of [
      ['positive', false, 'lookup', 0], ['confined-positive-helper', true, 'control', 0], ['denied', true, 'lookup', 'SIGKILL'],
    ]) {
      const witness = path.join(runtime, `${label}-${service}.witness`);
      check(`${label}-lookup-${service}`, '/usr/bin/python3', ['-c', source, mode, service, witness], confined, expected, witness);
    }
  }
  requireThat(fs.readFileSync(sentinel, 'utf8') === 'OWNED CONTROL\n' && !fs.existsSync(path.join(denied, 'bad')) && !fs.existsSync(path.join(root, 'scoped_dir.fixture')), 'Owned control mutated');
  const report = { kind: 'native-confinement-controls', platform: os.release(), root,
    profileSha256: crypto.createHash('sha256').update(profile).digest('hex'), results,
    status: results.every(r => r.passed) ? 'controls-passed' : 'failed',
    unverified: ['network rules', 'Electron broker inheritance/alternate services', 'Electron caches/preferences fixture', 'production candidate'] };
  fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(report, null, 2));
  requireThat(report.status === 'controls-passed', `Native control failure: ${root}/results.json`);
  return report;
}
module.exports = { outsideWriteDenied, machLookupSource, controls };
if (require.main === module) {
  try { console.log(JSON.stringify(controls({ reviewed: process.argv.length === 3 && process.argv[2] === '--parent-reviewed-controls' }), null, 2)); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
