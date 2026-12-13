#!/usr/bin/env node
'use strict';
// No effects on import. Native execution requires a new parent review of the pinned sources.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { profileFor, portsFor, requireThat } = require('./release-smoke-policy');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function networkControls({ reviewed = false, platform = process.platform, run = spawnSync } = {}) {
  requireThat(reviewed && platform === 'darwin', 'Requires parent-reviewed network controls on macOS');
  const root = fs.mkdtempSync('/private/tmp/sas-smoke-network-');
  const runtime = path.join(root, 'runtime'); fs.mkdirSync(runtime, { mode: 0o700 });
  fs.mkdirSync(path.join(runtime, 'tmp'), { mode: 0o700 });
  const fixtureBytes = fs.readFileSync(path.join(__dirname, 'release-smoke-network-fixture.py'));
  const fixture = path.join(runtime, 'fixture.py'); fs.writeFileSync(fixture, fixtureBytes, { mode: 0o400, flag: 'wx' });
  const profile = profileFor({ runtime, realHome: os.userInfo().homedir, ports: portsFor(21843) });
  const profileFile = path.join(root, 'network.sb'); fs.writeFileSync(profileFile, profile, { mode: 0o400, flag: 'wx' });
  const command = ['/usr/bin/python3', fixture, 'supervise', profileFile, runtime];
  const r = run(command[0], command.slice(1), { cwd: runtime, encoding: 'utf8', timeout: 120000,
    env: { HOME: runtime, CFFIXED_USER_HOME: runtime, TMPDIR: path.join(runtime, 'tmp'), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', PYTHONDONTWRITEBYTECODE: '1' } });
  let controls;
  try { controls = JSON.parse(r.stdout || ''); } catch { controls = { status: 'failed', error: 'No complete network control report' }; }
  const report = { schema: 1, kind: 'native-network-confinement-controls', platform: os.release(), arch: os.arch(), root,
    command, profileSha256: hash(profile), fixtureSha256: hash(fixtureBytes),
    helperSha256: hash(fs.readFileSync(__filename)), policySourceSha256: hash(fs.readFileSync(path.join(__dirname, 'release-smoke-policy.js'))),
    status: !r.error && r.status === 0 && !r.signal && controls.status === 'controls-passed' ? 'controls-passed' : 'failed',
    exitCode: r.status, signal: r.signal, error: r.error?.message, controls, stderr: String(r.stderr || '').slice(0, 4000),
    unverified: ['remote IP denial (no external connections attempted)', 'other Mach brokers', 'owned-domain Electron fixture', 'production candidate'] };
  const file = path.join(root, 'results.json'); fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  requireThat(report.status === 'controls-passed', `Network control failure: ${file}`);
  return report;
}
module.exports = { networkControls };
if (require.main === module) {
  try { console.log(JSON.stringify(networkControls({ reviewed: process.argv.length === 3 && process.argv[2] === '--parent-reviewed-network-controls' }), null, 2)); }
  catch (e) { console.error(e.message); process.exitCode = 1; }
}
