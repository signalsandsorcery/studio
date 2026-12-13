/** @jest-environment node */

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const scripts = path.join(__dirname, '..');
const labParent = () => path.join(fs.realpathSync.native(os.userInfo().homedir), 'sas-lab', 'home');

const jestStandIn = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const trace = process.env.SAS_CORE_RUNNER_FIXTURE_TRACE;
if (process.argv[2] === 'descendant') {
  process.stdout.write('ready');
  setInterval(() => {}, 1000);
} else {
  const root = process.env.SAS_CORE_TEST_LAB_ROOT;
  const home = process.env.HOME;
  assert.equal(process.env.SAS_REQUIRE_ISOLATED_HOME, '1');
  assert.equal(process.env.SAS_TEST_DUMMY_DEVICE, '1');
  assert.equal(home, process.env.CFFIXED_USER_HOME);
  assert.equal(home, process.env.USERPROFILE);
  assert.equal(home, process.env.HOMEDRIVE + process.env.HOMEPATH);
  assert.equal(path.dirname(home), root);
  assert.deepEqual(fs.readdirSync(home).sort(), ['AppData', 'tmp']);
  for (const name of ['APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR']) {
    assert.ok(fs.realpathSync.native(process.env[name]).startsWith(home + path.sep));
    assert.deepEqual(fs.readdirSync(process.env[name]), []);
  }
  console.log('synthetic Jest used its isolated home');
  if (process.argv.includes('--fixture-descendant')) {
    const child = spawn(process.execPath, [__filename, 'descendant'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    child.stdout.once('data', bytes => {
      assert.equal(bytes.toString(), 'ready');
      assert.equal(child.exitCode, null);
      fs.writeFileSync(trace, JSON.stringify({ root, descendant: child.pid }));
      child.stdout.destroy();
      child.unref();
    });
  } else {
    fs.writeFileSync(trace, JSON.stringify({ root }));
  }
}
`;

function runCase({ partial = false, descendant = false } = {}) {
  const parent = labParent();
  assert.equal(fs.realpathSync.native(parent), parent);
  const fixture = fs.mkdtempSync(path.join(parent, 'sas-core-runner-unit-'));
  for (const name of ['run-core-tests-isolated.js', 'utils/isolated-engine-test-env.js', 'utils/run-core-win-job.py']) {
    const destination = path.join(fixture, 'scripts', name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(scripts, name), destination);
  }

  const jest = path.join(fixture, 'node_modules', 'jest', 'bin', 'jest.js');
  fs.mkdirSync(path.dirname(jest), { recursive: true });
  fs.writeFileSync(jest, jestStandIn);
  if (partial) {
    const helper = path.join(fixture, 'scripts', 'utils', 'run-core-win-job.py');
    const source = fs.readFileSync(helper, 'utf8');
    const line = 'print(f"drained {code}", flush=True)';
    assert.equal(source.split(line).length, 2);
    fs.writeFileSync(helper, source.replace(line, 'print(f"drained {code}", end="", flush=True)'));
  }

  const trace = path.join(fixture, 'trace.json');
  const entry = path.join(fixture, 'scripts', 'run-core-tests-isolated.js');
  const args = [entry, '--core-bin', process.execPath, '--port', '12577', '--timeout-s', '5'];
  if (descendant) args.push('--fixture-descendant');
  const result = spawnSync(process.execPath, args, {
    cwd: fixture,
    env: { ...process.env, SAS_CORE_RUNNER_FIXTURE_TRACE: trace },
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.match(result.stderr, /synthetic Jest used its isolated home/);
  assert.match(result.stderr, /Windows job drained: root exited/);
  const state = JSON.parse(fs.readFileSync(trace, 'utf8'));
  assert.equal(path.dirname(state.root), parent);
  assert.equal(result.status, partial ? 1 : 0, result.stderr);
  assert.equal(fs.existsSync(state.root), partial);
  if (partial) assert.match(result.stderr, /no matching verified Windows job drain/);
  if (descendant) {
    assert.ok(Number.isInteger(state.descendant) && state.descendant > 1);
    assert.throws(() => process.kill(state.descendant, 0), { code: 'ESRCH' });
  }
  // The runner-owned lab is an independent sibling. Leave the intentional no-drain case for inspection.
  assert.equal(fs.realpathSync.native(fixture), fixture);
  fs.rmSync(fixture, { recursive: true });
  return state.root;
}

test('Windows core runner isolates the home and removes the drained lab', () => {
  runCase();
});

test('Windows core runner retains scratch when the drain line is incomplete', () => {
  console.log(`retained lab: ${runCase({ partial: true })}`);
});

test('Windows core runner drains a live descendant after normal root exit', () => {
  runCase({ descendant: true });
});
