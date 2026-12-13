'use strict';
// D-690 (Steve: "Chromium sandbox off, smoke only (Recommended)"): only the packaged-smoke launcher passes the
// Chromium sandbox-off switch; the shipped app's launch never does. Pure checks, no process is started.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const policy = require('../release-smoke-policy');
const sandbox = require('../release-smoke-sandbox');
const review = require('../release-smoke-sandbox-review');

const APP = path.resolve(__dirname, '../..');
// Any way to turn a Chromium/Electron sandbox off from the command line, the environment or code.
const SANDBOX_OFF = /no-sandbox|disable-[a-z-]*sandbox|ELECTRON_DISABLE_SANDBOX|noSandbox|disableSandbox/i;

test('the smoke-only switch set is exactly --no-sandbox, frozen, and smokeAppArgs puts it before the owned storage roots', () => {
  assert.deepEqual([...policy.SMOKE_ONLY_CHROMIUM_SWITCHES], ['--no-sandbox']);
  assert.ok(Object.isFrozen(policy.SMOKE_ONLY_CHROMIUM_SWITCHES));
  assert.deepEqual(policy.smokeAppArgs({ userData: '/private/tmp/r/u', cache: '/private/tmp/r/c' }),
    ['--no-sandbox', '--user-data-dir=/private/tmp/r/u', '--disk-cache-dir=/private/tmp/r/c']);
  assert.throws(() => policy.smokeAppArgs({ userData: 'rel', cache: '/c' }), /Absolute/);
  assert.ok(!SANDBOX_OFF.test(policy.profileFor({ runtime: '/private/tmp/run', realHome: '/Users/test', ports: policy.portsFor(21843) })),
    'the outer Seatbelt profile itself is unchanged by D-690');
});

test('the packaged-smoke launcher passes --no-sandbox exactly once, as an app argument after the executable', () => {
  const control = fs.mkdtempSync('/private/tmp/sas-d690-unit-');
  try {
    const paths = { userData: '/private/tmp/sas-packaged-smoke-x/home/Library/Application Support/signals-and-sorcery', cache: '/private/tmp/sas-packaged-smoke-x/rc' };
    const session = { control, profile: `${control}/confinement.sb`, supervisor: `${control}/supervisor.py`, runtime: control, env: { PATH: '/usr/bin' },
      executable: '/private/tmp/sas-packaged-smoke-x/image/Signals & Sorcery.app/Contents/MacOS/Signals & Sorcery', contract: { nonce: 'a'.repeat(64), paths } };
    let seen;
    const child = new EventEmitter();
    Object.assign(child, { pid: 4100, exitCode: null, signalCode: null, stdin: new EventEmitter(), stdio: [null, null, null, new EventEmitter()] });
    const python = require('../release-smoke-python-identity').manifest;
    sandbox.launch(session, { python: () => python, spawnProcess: (exe, args, opts) => { seen = { exe, args, opts }; return child; } });
    assert.equal(seen.exe, '/usr/bin/sandbox-exec');
    const at = seen.args.indexOf(session.executable);
    // S-871 P12: the pinned launcher (not the xcrun shim), with -B so no bytecode cache lands in the owned home.
    assert.deepEqual(seen.args.slice(0, at), ['-f', session.profile, python.launcher.path, '-B', session.supervisor, session.contract.nonce]);
    assert.deepEqual(seen.args.slice(at + 1), policy.smokeAppArgs(paths));
    assert.equal(seen.args.filter(a => a === '--no-sandbox').length, 1);
    assert.equal(seen.args.filter(a => SANDBOX_OFF.test(a)).length, 1, 'no other sandbox-off switch');
    assert.ok(!Object.entries(seen.opts.env).some(([k, v]) => SANDBOX_OFF.test(k) || SANDBOX_OFF.test(String(v))), 'no sandbox-off environment');
  } finally { fs.rmSync(control, { recursive: true, force: true }); }
});

test('the review fixture runs with exactly the smoke argv', () => {
  const cmd = review.fixtureCommand('/private/tmp/b/OwnedFixture.app', '/private/tmp/b/run');
  assert.deepEqual(cmd, ['/private/tmp/b/OwnedFixture.app/Contents/MacOS/Electron', ...policy.smokeAppArgs({ userData: '/private/tmp/b/run/userData', cache: '/private/tmp/b/run/cache' })]);
  assert.equal(review.sameSwitches(cmd), true);
});

/** Every file of the shipped app's launch path: the app source tree, the electron-builder config and the bundle plists. */
function productionLaunchSources() {
  const out = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const p = path.join(dir, name);
      const st = fs.lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile() && /\.(ts|tsx|js|cjs|mjs|json)$/.test(name)) out.push(p);
    }
  })(path.join(APP, 'src'));
  out.push(path.join(APP, 'package.json'));
  for (const name of fs.readdirSync(path.join(APP, 'build')).sort()) if (name.endsWith('.plist')) out.push(path.join(APP, 'build', name));
  return out;
}

test('the production launch never turns the Chromium sandbox off (src/, electron-builder config, bundle plists)', () => {
  const files = productionLaunchSources();
  assert.ok(files.some(f => f.endsWith('/src/main/main-entry.ts')) && files.some(f => f.endsWith('/src/main/index.ts')), 'the main-process entry is scanned');
  assert.ok(files.some(f => f.endsWith('/build/entitlements.mac.plist')), 'the bundle entitlements are scanned');
  assert.ok(files.length > 500, `the whole app source tree is scanned (${files.length} files)`);
  const hits = files.flatMap(f => fs.readFileSync(f, 'utf8').split('\n').map((line, i) => [f, i + 1, line]).filter(([, , line]) => SANDBOX_OFF.test(line)))
    .map(([f, n, line]) => `${path.relative(APP, f)}:${n}: ${line.trim().slice(0, 160)}`);
  assert.deepEqual(hits, [], 'only the packaged-smoke launcher (scripts/release-smoke-policy.js via release-smoke-sandbox.js) may pass a sandbox-off switch');
  const builder = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8')).build;
  assert.ok(builder && !SANDBOX_OFF.test(JSON.stringify(builder)), 'electron-builder config');
});
