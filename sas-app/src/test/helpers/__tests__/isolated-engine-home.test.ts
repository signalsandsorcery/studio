/**
 * S-305 — the spawning side's isolated-home rule (mirrors sas-audio-engine IsolatedHome.h): a test
 * engine may only be spawned when every variable that decides its home points OUTSIDE the real home.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { coreLabRootViolation, CORE_TEST_RUNNER_LAB_ROOT_VAR, isolatedHomeViolation, isUnderHome, testEngineEnv } from '../isolated-engine-home';

const REAL = '/Users/somebody';
const SCRATCH = '/private/var/folders/xy/T/sas-engine-test-home-abc';

describe('isUnderHome', () => {
  it('the home itself and anything inside it; never a sibling that merely shares the prefix', () => {
    expect(isUnderHome(REAL, REAL)).toBe(true);
    expect(isUnderHome(`${REAL}/`, REAL)).toBe(true);
    expect(isUnderHome(`${REAL}/sas-platform/scratch`, REAL)).toBe(true);
    expect(isUnderHome('/Users/somebody2', REAL)).toBe(false);
    expect(isUnderHome(SCRATCH, REAL)).toBe(false);
    expect(isUnderHome('', REAL)).toBe(false);
  });
});

describe('isolatedHomeViolation (macOS: HOME and CFFIXED_USER_HOME both decide)', () => {
  const check = (env: Record<string, string | undefined>): string => isolatedHomeViolation({ platform: 'darwin', env, realHome: REAL });

  it('both on a scratch dir outside the real home → allowed', () => {
    expect(check({ HOME: SCRATCH, CFFIXED_USER_HOME: SCRATCH })).toBe('');
  });

  it('a bare engine-tier run under the real home (the 10-09 release run) → refused, naming the fix', () => {
    const why = check({ HOME: REAL });
    expect(why).toContain(`Refusing to spawn a test engine: HOME=${REAL} is your real home`);
    expect(why).toContain('npm run test:core');
  });

  it('HOME moved but CFFIXED_USER_HOME missing (the native engine would still use the real profile) → refused', () => {
    expect(check({ HOME: SCRATCH })).toContain('CFFIXED_USER_HOME is not set');
  });

  it('either variable on the real home, or inside it → refused', () => {
    expect(check({ HOME: REAL, CFFIXED_USER_HOME: SCRATCH })).toContain(`HOME=${REAL} is your real home`);
    expect(check({ HOME: SCRATCH, CFFIXED_USER_HOME: `${REAL}/tmp/home` })).toContain('CFFIXED_USER_HOME=');
  });

  it('a scratch home strictly inside ~/sas-lab/home is the lab\'s, not the real profile → allowed; the lab home itself → refused', () => {
    const lab = { HOME: '/Users/me/sas-lab/home/sas-core-lab-x/home', CFFIXED_USER_HOME: '/Users/me/sas-lab/home/sas-core-lab-x/home' };
    expect(isolatedHomeViolation({ platform: 'darwin', env: lab, realHome: '/Users/me' })).toBe('');
    const bare = { HOME: '/Users/me/sas-lab/home', CFFIXED_USER_HOME: '/Users/me/sas-lab/home' };
    expect(isolatedHomeViolation({ platform: 'darwin', env: bare, realHome: '/Users/me' })).toMatch(/real home/);
    const beside = { HOME: '/Users/me/sas-lab/other', CFFIXED_USER_HOME: '/Users/me/sas-lab/other' };
    expect(isolatedHomeViolation({ platform: 'darwin', env: beside, realHome: '/Users/me' })).toMatch(/real home/);
  });

  it('an unknown real home → refused', () => {
    expect(isolatedHomeViolation({ platform: 'darwin', env: { HOME: SCRATCH, CFFIXED_USER_HOME: SCRATCH }, realHome: '' })).toContain(
      'the real home is unknown'
    );
  });
});

describe('isolatedHomeViolation on other platforms', () => {
  it('Linux: HOME alone decides', () => {
    expect(isolatedHomeViolation({ platform: 'linux', env: { HOME: '/tmp/scratch' }, realHome: '/home/somebody' })).toBe('');
    expect(isolatedHomeViolation({ platform: 'linux', env: { HOME: '/home/somebody' }, realHome: '/home/somebody' })).toContain('real home');
  });

  it('Windows: not applied (no CFFIXED_USER_HOME; the engine guard cannot tell the real home)', () => {
    expect(isolatedHomeViolation({ platform: 'win32', env: {}, realHome: 'C:\\Users\\somebody' })).toBe('');
  });
});

describe('testEngineEnv', () => {
  it('adds SAS_REQUIRE_ISOLATED_HOME=1 (the engine refuses a real home too) and SAS_EXIT_WITH_PARENT=1', () => {
    expect(testEngineEnv('darwin', { HOME: SCRATCH, CFFIXED_USER_HOME: SCRATCH })).toEqual({
      HOME: SCRATCH,
      CFFIXED_USER_HOME: SCRATCH,
      SAS_REQUIRE_ISOLATED_HOME: '1',
      SAS_EXIT_WITH_PARENT: '1',
    });
  });

  it('never sets SAS_REQUIRE_ISOLATED_HOME on Windows (the engine would refuse every start there)', () => {
    expect(testEngineEnv('win32', { USERPROFILE: 'C:\\Users\\somebody' })).toEqual({ USERPROFILE: 'C:\\Users\\somebody', SAS_EXIT_WITH_PARENT: '1' });
  });
});

describe('coreLabRootViolation (S-871: the lab-core suites, Mac B lab rule or the runner root)', () => {
  // Real folders: the check compares realpaths (macOS /var -> /private/var).
  let base: string;
  let realHome: string;
  let tmpDir: string;
  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 's871-labroot-')));
    realHome = path.join(base, 'Users', 'somebody');
    tmpDir = path.join(base, 'T');
    fs.mkdirSync(path.join(realHome, 'sas-lab', 'home'), { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

  const makeRoot = (parent: string, name: string): { root: string; home: string } => {
    const root = path.join(parent, name);
    const home = path.join(root, 'home');
    fs.mkdirSync(home, { recursive: true });
    return { root, home };
  };
  const envFor = (home: string, extra: Record<string, string> = {}): Record<string, string> => ({
    HOME: home,
    CFFIXED_USER_HOME: home,
    SAS_REQUIRE_ISOLATED_HOME: '1',
    ...extra,
  });

  it("A: a fresh folder inside ~/sas-lab/home → allowed (Mac B's lab rule); the lab home itself → refused", () => {
    const labHome = path.join(realHome, 'sas-lab', 'home');
    const { root, home } = makeRoot(labHome, 'sas-core-lab-x');
    expect(coreLabRootViolation({ labRoot: root, env: envFor(home), realHome, tmpDir })).toBe('');
    const inner = path.join(labHome, 'home');
    fs.mkdirSync(inner, { recursive: true });
    expect(coreLabRootViolation({ labRoot: labHome, env: envFor(inner), realHome, tmpDir })).toMatch(/must be a fresh folder/);
  });

  it("B: the runner's own sas-core-lab-* root in the temp dir, named by the runner → allowed (no ~/sas-lab needed)", () => {
    fs.rmSync(path.join(realHome, 'sas-lab'), { recursive: true, force: true }); // a clean machine
    const { root, home } = makeRoot(tmpDir, 'sas-core-lab-abc');
    expect(coreLabRootViolation({ labRoot: root, env: envFor(home, { [CORE_TEST_RUNNER_LAB_ROOT_VAR]: root }), realHome, tmpDir })).toBe('');
  });

  it('B compares realpaths: a symlinked spelling of the same root and temp dir is the same root', () => {
    const { root, home } = makeRoot(tmpDir, 'sas-core-lab-abc');
    const link = path.join(base, 'var');
    fs.symlinkSync(base, link);
    const viaLink = path.join(link, 'T', 'sas-core-lab-abc');
    expect(coreLabRootViolation({ labRoot: viaLink, env: envFor(path.join(viaLink, 'home'), { [CORE_TEST_RUNNER_LAB_ROOT_VAR]: root }), realHome, tmpDir: path.join(link, 'T') })).toBe('');
    expect(home).toBe(path.join(root, 'home'));
  });

  it('B refuses: no runner marker, a marker naming another root, a root not named sas-core-lab-*, a root not directly in the temp dir', () => {
    const { root, home } = makeRoot(tmpDir, 'sas-core-lab-abc');
    expect(coreLabRootViolation({ labRoot: root, env: envFor(home), realHome, tmpDir })).toMatch(/must be a fresh folder/);
    const other = makeRoot(tmpDir, 'sas-core-lab-other').root;
    expect(coreLabRootViolation({ labRoot: root, env: envFor(home, { [CORE_TEST_RUNNER_LAB_ROOT_VAR]: other }), realHome, tmpDir })).toMatch(/must be a fresh folder/);
    const odd = makeRoot(tmpDir, 'scratch');
    expect(coreLabRootViolation({ labRoot: odd.root, env: envFor(odd.home, { [CORE_TEST_RUNNER_LAB_ROOT_VAR]: odd.root }), realHome, tmpDir })).toMatch(/must be a fresh folder/);
    const deep = makeRoot(path.join(tmpDir, 'nested'), 'sas-core-lab-deep');
    expect(coreLabRootViolation({ labRoot: deep.root, env: envFor(deep.home, { [CORE_TEST_RUNNER_LAB_ROOT_VAR]: deep.root }), realHome, tmpDir })).toMatch(/must be a fresh folder/);
  });

  it('B never accepts a root under the real home outside ~/sas-lab/home (e.g. a temp dir pointed into the home or the app data)', () => {
    const homeTmp = path.join(realHome, 'Library', 'Application Support');
    fs.mkdirSync(homeTmp, { recursive: true });
    const { root, home } = makeRoot(homeTmp, 'sas-core-lab-abc');
    expect(coreLabRootViolation({ labRoot: root, env: envFor(home, { [CORE_TEST_RUNNER_LAB_ROOT_VAR]: root }), realHome, tmpDir: homeTmp })).toMatch(/must be a fresh folder/);
  });

  it('HOME must be strictly inside the lab root, equal to CFFIXED_USER_HOME, with SAS_REQUIRE_ISOLATED_HOME=1; the root must exist', () => {
    const { root, home } = makeRoot(tmpDir, 'sas-core-lab-abc');
    const marker = { [CORE_TEST_RUNNER_LAB_ROOT_VAR]: root };
    expect(coreLabRootViolation({ labRoot: root, env: { ...envFor(home, marker), SAS_REQUIRE_ISOLATED_HOME: '' }, realHome, tmpDir })).toMatch(/SAS_REQUIRE_ISOLATED_HOME=1/);
    expect(coreLabRootViolation({ labRoot: root, env: { ...envFor(home, marker), CFFIXED_USER_HOME: realHome }, realHome, tmpDir })).toMatch(/same scratch home/);
    expect(coreLabRootViolation({ labRoot: root, env: envFor(root, marker), realHome, tmpDir })).toMatch(/strictly inside/);
    expect(coreLabRootViolation({ labRoot: root, env: envFor(realHome, marker), realHome, tmpDir })).toMatch(/strictly inside/);
    expect(coreLabRootViolation({ labRoot: path.join(tmpDir, 'sas-core-lab-gone'), env: envFor(home, marker), realHome, tmpDir })).toMatch(/does not exist/);
    expect(coreLabRootViolation({ labRoot: '', env: envFor(home, marker), realHome, tmpDir })).toMatch(/does not exist/);
  });
});
