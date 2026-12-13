/**
 * S-509 (L5 S8): the engine-core tier's scratch home is a LAB ROOT. A lab `sas-core` refuses to start unless HOME and
 * CFFIXED_USER_HOME sit strictly inside its `--lab-root` (sas-guard home.rs), so `labRoot: true` makes a fresh lab
 * root in the temp dir with the home inside it. The C++ tier's shape (S-305) is unchanged without it.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { coreLabRootViolation, isolatedHomeViolation } from '../../src/test/helpers/isolated-engine-home';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { makeIsolatedEngineTestEnv } = require('../utils/isolated-engine-test-env') as {
  makeIsolatedEngineTestEnv: (
    baseEnv: Record<string, string | undefined>,
    options?: { platform?: NodeJS.Platform; tmpRoot?: string; realHome?: string; seedPluginList?: boolean; labRoot?: boolean }
  ) => { env: Record<string, string | undefined>; home: string | null; labRoot: string | null; cleanup: () => void; seed: unknown };
};

let tmpRoot: string;
let fakeRealHome: string;

beforeEach(() => {
  tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's509-')));
  fakeRealHome = path.join(tmpRoot, 'real-home');
  fs.mkdirSync(fakeRealHome);
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('makeIsolatedEngineTestEnv({ labRoot: true })', () => {
  it('makes a fresh lab root with the home strictly inside it, and names it', () => {
    const r = makeIsolatedEngineTestEnv({ PATH: '/usr/bin' }, { platform: 'darwin', tmpRoot, realHome: fakeRealHome, labRoot: true });
    expect(r.labRoot).not.toBeNull();
    const labRoot = r.labRoot as string;
    expect(path.basename(labRoot)).toMatch(/^sas-core-lab-/);
    // inside <real home>/sas-lab/home: a lab sas-core's guard allows writes only under <real home>/sas-lab
    expect(path.dirname(labRoot)).toBe(path.join(fakeRealHome, 'sas-lab', 'home'));
    expect(r.home).toBe(path.join(labRoot, 'home'));
    expect(fs.statSync(r.home as string).isDirectory()).toBe(true);
    expect(r.env.HOME).toBe(r.home);
    expect(r.env.CFFIXED_USER_HOME).toBe(r.home);
    expect(r.env.SAS_REQUIRE_ISOLATED_HOME).toBe('1');
    expect(r.env.SAS_CORE_TEST_LAB_ROOT).toBe(labRoot);
    expect(r.env.PATH).toBe('/usr/bin');
    // The spawning side's own check passes (inside the lab home, not the real profile).
    expect(isolatedHomeViolation({ platform: 'darwin', env: r.env, realHome: fakeRealHome })).toBe('');
    // S-871: it names the root it made, and the lab-core suites' guard accepts it (shape A: inside ~/sas-lab/home).
    expect(r.env.SAS_CORE_TEST_RUNNER_LAB_ROOT).toBe(labRoot);
    expect(coreLabRootViolation({ labRoot, env: r.env, realHome: fakeRealHome, tmpDir: tmpRoot })).toBe('');
  });

  it('seeds no plugin list (the core hosts none yet), even when the real home has one', () => {
    const settings = path.join(fakeRealHome, 'Library', 'SAS Audio Engine', 'Settings.xml');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    fs.writeFileSync(settings, '<PROPERTIES><VALUE name="knownPluginList64"><KNOWNPLUGINS></KNOWNPLUGINS></VALUE></PROPERTIES>');
    const r = makeIsolatedEngineTestEnv({}, { platform: 'darwin', tmpRoot, realHome: fakeRealHome, labRoot: true });
    expect(r.seed).toBeNull();
    expect(fs.existsSync(path.join(r.home as string, 'Library'))).toBe(false);
  });

  it('cleanup removes the whole lab root (and nothing beside it)', () => {
    const beside = path.join(tmpRoot, 'beside');
    fs.mkdirSync(beside);
    const r = makeIsolatedEngineTestEnv({}, { platform: 'darwin', tmpRoot, realHome: fakeRealHome, labRoot: true });
    fs.writeFileSync(path.join(r.home as string, 'x.txt'), 'x');
    r.cleanup();
    expect(fs.existsSync(r.labRoot as string)).toBe(false);
    expect(fs.existsSync(beside)).toBe(true);
  });

  it('without labRoot the C++ tier shape is unchanged (labRoot null, no SAS_CORE_TEST_LAB_ROOT)', () => {
    const r = makeIsolatedEngineTestEnv({}, { platform: 'darwin', tmpRoot, realHome: fakeRealHome, seedPluginList: false });
    expect(r.labRoot).toBeNull();
    expect(path.basename(r.home as string)).toMatch(/^sas-engine-test-home-/);
    expect(r.env.SAS_CORE_TEST_LAB_ROOT).toBeUndefined();
    r.cleanup();
    expect(fs.existsSync(r.home as string)).toBe(false);
  });

  // The Windows core lab-root path is covered through the runner in run-core-tests-isolated.win32.test.js.
  it('the legacy Windows non-core tier still passes the environment through', () => {
    const r = makeIsolatedEngineTestEnv({ A: '1' }, { platform: 'win32', tmpRoot });
    expect(r).toMatchObject({ env: { A: '1' }, home: null, labRoot: null, seed: null });
  });
});
