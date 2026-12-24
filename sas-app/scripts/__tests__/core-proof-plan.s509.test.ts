/**
 * S-509 (L5 slice S8): the proof harness's pure half (scripts/live-electron/core-proof-plan.js). These pin the safety
 * rules a live run depends on: no live port, no scratch dir in the real home / ~/Library / ~/sas-platform / ~/sas-lab,
 * an environment built from nothing with the isolation keys and the core flag, the lab core's root, the steps, and
 * how a reply is judged (a GAP only for the named typed refusal).
 */
import * as path from 'path';
import { notOnWindows } from '../../src/test/helpers/not-on-windows';

const itOnMac = notOnWindows('the live proof is a macOS tool');

interface ProofOpts {
  coreBin: string;
  scratch: string;
  appRoot: string;
  sqliteElectron: string;
  dryRun: boolean;
  ports: { engine: number; api: number; mcp: number };
  stepTimeoutMs: number;
  totalTimeoutMs: number;
  stallMs: number;
  only: string[] | null;
  skip: string[];
  keepScratch: boolean;
}
interface Step {
  id: string;
  slice: string;
  title: string;
  expect: 'pass' | 'gap';
  gap?: string;
}
type Verdict = 'PASS' | 'GAP' | 'FAIL' | 'SKIP' | 'TIMEOUT';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const plan = require('../live-electron/core-proof-plan.js') as {
  DEFAULT_PORTS: { engine: number; api: number; mcp: number };
  DEFAULT_STALL_MS: number;
  PROOF_STEPS: readonly Step[];
  buildProofEnv: (a: { scratch: string; ports: { engine: number; api: number; mcp: number }; coreBuild: 'lab' | 'production'; nodeDir?: string }) => Record<string, string>;
  FIXED_PATH: string;
  LAUNCH_TIMEOUT_MS: number;
  STALL_MIN_EXCLUSIVE_MS: number;
  STALL_MAX_EXCLUSIVE_MS: number;
  ENGINE_FALLBACK_SPAN: number;
  coreBinPathViolation: (p: string) => string;
  portsToCheck: (p: { engine: number; api: number; mcp: number }) => Record<string, number>;
  coreCheckArgs: (a: { scratch: string; ports: { engine: number; api: number; mcp: number }; coreBuild: 'lab' | 'production' }) => string[];
  describePlan: (opts: ProofOpts, facts: Record<string, unknown>, env: Record<string, string>) => string;
  formatResults: (r: Array<{ id: string; slice: string; verdict: Verdict; ms: number; detail?: string }>) => string;
  isForbiddenPort: (p: number) => boolean;
  judgeStep: (s: Step, o: { ok?: boolean; code?: string; skipped?: string; timedOut?: boolean }) => Verdict;
  parseProofArgs: (argv: string[], env: Record<string, string | undefined>, d?: { scratch?: string; appRoot?: string }) => { ok: true; opts: ProofOpts } | { ok: false; error: string };
  portViolation: (name: string, p: number) => string;
  preflightViolations: (opts: ProofOpts, facts: { realHome: string; coreBinExecutable: boolean; appBuilt: boolean; electronMissing?: string | null }) => string[];
  scratchViolation: (s: string, realHome: string) => string;
  selectSteps: (only: string[] | null, skip: string[]) => Step[];
  verdictOf: (r: Array<{ id: string; verdict: Verdict }>) => { green: boolean; failed: string[] };
};

const HOME = '/Users/someone';

function opts(over: Partial<ProofOpts> = {}): ProofOpts {
  const p = plan.parseProofArgs([], {}, { appRoot: '/w/sas-app', scratch: '/Users/someone/sas-worktrees/s8/run' });
  if (!p.ok) throw new Error(p.error);
  return { ...p.opts, coreBin: '/x/sas-core', sqliteElectron: '/x/better-sqlite3', ...over };
}

describe('ports', () => {
  it('refuses the live app ports and the jest API port, accepts the proof defaults', () => {
    for (const p of [9998, 10004, 10010, 7655, 19100, 17655]) expect(plan.isForbiddenPort(p)).toBe(true);
    for (const p of [9997, 10011, 12480, 27681, 29181]) expect(plan.isForbiddenPort(p)).toBe(false);
    expect(plan.DEFAULT_PORTS).toEqual({ engine: 12480, api: 27681, mcp: 29181 });
    expect(Object.values(plan.DEFAULT_PORTS).every((p) => plan.portViolation('x', p) === '')).toBe(true);
    expect(plan.portViolation('engine', 9998)).toMatch(/live app/);
    expect(plan.portViolation('api', 80)).toMatch(/1024-65535/);
  });
});

describe('scratchViolation', () => {
  it('accepts a worktree scratch dir and the temp dir', () => {
    expect(plan.scratchViolation('/Users/someone/sas-worktrees/s8/run', HOME)).toBe('');
    expect(plan.scratchViolation('/private/var/folders/ab/T/sas-core-proof', HOME)).toBe('');
  });

  it.each([
    ['relative', 'sas-worktrees/s8/run', /absolute/],
    ['root', '/', /root/],
    ['the real home', '/Users/someone', /real home/],
    ['an ancestor of the home', '/Users', /real home/],
    ['~/Library', '/Users/someone/Library/Application Support/x', /Library/],
    ['the live tree', '/Users/someone/sas-platform/sas-app/tmp', /live platform tree/],
    ['the lab', '/Users/someone/sas-lab/home/s8', /lab/],
    ['the Desktop', '/Users/someone/Desktop/x', /Desktop/],
    ['letter case does not dodge it', '/users/SOMEONE/SAS-PLATFORM/x', /live platform tree/],
  ])('refuses %s', (_name, dir, why) => {
    expect(plan.scratchViolation(dir, HOME)).toMatch(why);
  });
});

describe('parseProofArgs', () => {
  it('defaults from the environment, flags override', () => {
    const p = plan.parseProofArgs(['--dry-run', '--api-port', '27999', '--only', 'project-new, mix', '--stall-ms', '17000'], { SAS_CORE_BIN: '/env/sas-core', CORE_PROOF_SCRATCH: '/s' });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.opts).toMatchObject({ coreBin: '/env/sas-core', scratch: '/s', dryRun: true, only: ['project-new', 'mix'], stallMs: 17000 });
    expect(p.opts.ports).toEqual({ engine: 12480, api: 27999, mcp: 29181 });
  });

  it('refuses an unknown flag, a missing value and a non-number', () => {
    expect(plan.parseProofArgs(['--frobnicate'], {})).toEqual({ ok: false, error: 'unknown argument --frobnicate' });
    expect(plan.parseProofArgs(['--core-bin'], {})).toEqual({ ok: false, error: '--core-bin needs a value' });
    expect(plan.parseProofArgs(['--engine-port', 'x'], {})).toMatchObject({ ok: false, error: expect.stringContaining('positive number') });
  });
});

describe('preflightViolations', () => {
  const facts = { realHome: HOME, coreBinExecutable: true, appBuilt: true };

  it('a ready run has none', () => {
    expect(plan.preflightViolations(opts(), facts)).toEqual([]);
  });

  it('names every missing piece of a live run', () => {
    const v = plan.preflightViolations(opts({ coreBin: '', sqliteElectron: '' }), { ...facts, coreBinExecutable: false, appBuilt: false });
    expect(v.join('\n')).toMatch(/no sas-core binary/);
    expect(v.join('\n')).toMatch(/no built main process/);
    expect(v.join('\n')).toMatch(/no better-sqlite3 copy/);
  });

  it('a live run refuses a tree without the Electron binary and names the fetch (Electron >= 42 has no install download)', () => {
    const missing = "Electron 45.5.0's binary is missing from /x/node_modules/electron/dist (...). With network access, run `node scripts/ensure-electron.js`";
    expect(plan.preflightViolations(opts(), { ...facts, electronMissing: missing })).toEqual([missing]);
    expect(plan.preflightViolations(opts({ dryRun: true }), { ...facts, electronMissing: missing })).toEqual([]);
  });

  it('a dry run needs no binary and no sqlite copy', () => {
    expect(plan.preflightViolations(opts({ coreBin: '', sqliteElectron: '', dryRun: true }), { ...facts, coreBinExecutable: false })).toEqual([]);
  });

  it('refuses the C++ engine as the core, a live port, equal ports, a bad scratch and a stall the health monitor would act on', () => {
    expect(plan.preflightViolations(opts({ coreBin: '/b/sas-audio-engine' }), facts).join('\n')).toMatch(/C\+\+ engine/);
    expect(plan.preflightViolations(opts({ ports: { engine: 9998, api: 27681, mcp: 29181 } }), facts).join('\n')).toMatch(/live app/);
    expect(plan.preflightViolations(opts({ ports: { engine: 12480, api: 12480, mcp: 29181 } }), facts).join('\n')).toMatch(/must differ/);
    expect(plan.preflightViolations(opts({ scratch: '/Users/someone/sas-platform/x' }), facts).join('\n')).toMatch(/live platform tree/);
    expect(plan.preflightViolations(opts({ stallMs: 30_000 }), facts).join('\n')).toMatch(/health monitor/);
  });

  it('S3: the stall must sit strictly between the 15 s intent timeout and 2 ping intervals (20 s)', () => {
    expect(plan.STALL_MIN_EXCLUSIVE_MS).toBe(15_000);
    expect(plan.STALL_MAX_EXCLUSIVE_MS).toBe(20_000);
    expect(plan.DEFAULT_STALL_MS).toBeGreaterThan(plan.STALL_MIN_EXCLUSIVE_MS);
    expect(plan.DEFAULT_STALL_MS).toBeLessThan(plan.STALL_MAX_EXCLUSIVE_MS);
    for (const ms of [15_000, 14_000]) expect(plan.preflightViolations(opts({ stallMs: ms }), facts).join('\n')).toMatch(/intent timeout/);
    for (const ms of [20_000, 25_000]) expect(plan.preflightViolations(opts({ stallMs: ms }), facts).join('\n')).toMatch(/health monitor/);
    for (const ms of [15_001, 19_999]) expect(plan.preflightViolations(opts({ stallMs: ms }), facts)).toEqual([]);
  });

  it('S4: the launch timeout is shorter than a step', () => {
    expect(plan.LAUNCH_TIMEOUT_MS).toBeLessThan(opts().stepTimeoutMs);
    expect(plan.preflightViolations(opts({ stepTimeoutMs: plan.LAUNCH_TIMEOUT_MS }), facts).join('\n')).toMatch(/launch timeout/);
  });

  it('S1: the binary path must name a core, never the C++ engine (checked before anything is spawned)', () => {
    expect(plan.coreBinPathViolation('/s8/bin/sas-core-automation-debug')).toBe('');
    expect(plan.coreBinPathViolation('/x/sas-core')).toBe('');
    expect(plan.coreBinPathViolation('/app/resources/audio-engine/arm64/sas-audio-engine')).toMatch(/C\+\+ engine/);
    expect(plan.coreBinPathViolation('/app/resources/audio-engine/arm64/sas-core')).toMatch(/C\+\+ engine/);
    expect(plan.coreBinPathViolation('/usr/bin/python3')).toMatch(/must start with sas-core/);
  });

  it('N6: every port of the app\'s engine fallback range is checked, and the API/MCP ports stay out of it', () => {
    const all = plan.portsToCheck(plan.DEFAULT_PORTS);
    expect(Object.values(all)).toEqual(expect.arrayContaining([12480, 12492, 27681, 29181]));
    expect(Object.keys(all)).toHaveLength(plan.ENGINE_FALLBACK_SPAN + 3);
    expect(plan.preflightViolations(opts({ ports: { engine: 9990, api: 27681, mcp: 29181 } }), facts).join('\n')).toMatch(/live app/);
    expect(plan.preflightViolations(opts({ ports: { engine: 12480, api: 12485, mcp: 29181 } }), facts).join('\n')).toMatch(/fallback range/);
  });
});

describe('buildProofEnv', () => {
  const ports = { engine: 12480, api: 27681, mcp: 29181 };

  itOnMac('is built from nothing: the isolation keys, the scratch ports, the dummy device and the core flag', () => {
    const env = plan.buildProofEnv({ scratch: '/s/run', ports, coreBuild: 'lab', nodeDir: '/opt/node/bin' });
    expect(env).toMatchObject({
      // N7: a fixed PATH plus node's own folder, never the caller's.
      PATH: `/opt/node/bin:${plan.FIXED_PATH}`,
      // N8: load-bearing: NODE_ENV=production keeps isDev false, so the fixed-port 7654 SimpleTestServer stays off.
      NODE_ENV: 'production',
      HOME: path.join('/s/run', 'home'),
      CFFIXED_USER_HOME: path.join('/s/run', 'home'),
      TMPDIR: `${path.join('/s/run', 'tmp')}/`,
      SAS_AUDIO_ENGINE_PORT: '12480',
      SAS_API_PORT: '27681',
      SAS_NATIVE_MCP_PORT: '29181',
      SAS_ENGINE_DUMMY_DEVICE: '1',
      SAS_TEST_DUMMY_DEVICE: '1',
      SAS_REQUIRE_ISOLATED_HOME: '1',
      SAS_ENGINE_IMPL: 'core-only',
      SAS_CORE_LAB: '1',
      SAS_CORE_LAB_ROOT: '/s/run',
      SAS_GATEWAY_URL: 'http://127.0.0.1:9',
    });
    // Nothing else: no inherited variable (a real HOME, a token, a stored engine flag) can reach the app.
    expect(Object.keys(env).sort()).toEqual(
      [
        'PATH', 'LANG', 'HOME', 'CFFIXED_USER_HOME', 'TMPDIR', 'NODE_ENV', 'E2E_TEST_MODE', 'DISABLE_ANALYTICS', 'SAS_GATEWAY_URL',
        'SAS_CORE_RENDER_CACHE_DIR', 'SAS_AUDIO_ENGINE_PORT', 'SAS_API_PORT', 'SAS_NATIVE_MCP_PORT', 'SAS_ENGINE_DUMMY_DEVICE',
        'SAS_TEST_DUMMY_DEVICE', 'SAS_REQUIRE_ISOLATED_HOME', 'SAS_ENGINE_IMPL', 'SAS_CORE_LAB', 'SAS_CORE_LAB_ROOT',
      ].sort()
    );
  });

  itOnMac("S-553: a core run names the core's own cache under the scratch home, never the C++ engine's variable", () => {
    for (const coreBuild of ['lab', 'production'] as const) {
      const env = plan.buildProofEnv({ scratch: '/s/run', ports, coreBuild });
      expect(env.SAS_CORE_RENDER_CACHE_DIR).toBe('/s/run/home/Library/Application Support/sas-core/render-cache-core');
      expect(env.SAS_RENDER_CACHE_DIR).toBeUndefined();
    }
  });

  it('a production core gets neither the lab flag nor a lab root', () => {
    const env = plan.buildProofEnv({ scratch: '/s/run', ports, coreBuild: 'production' });
    expect(env.SAS_CORE_LAB).toBeUndefined();
    expect(env.SAS_CORE_LAB_ROOT).toBeUndefined();
    expect(env.SAS_ENGINE_IMPL).toBe('core-only');
  });

  itOnMac("the core's --check-only gets the lab root (lab) or the app's crash-log folder (production, N3)", () => {
    expect(plan.coreCheckArgs({ scratch: '/s/run', ports, coreBuild: 'lab' })).toEqual(['--port', '12480', '--use-dummy-device', '--lab-root', '/s/run', '--check-only']);
    expect(plan.coreCheckArgs({ scratch: '/s/run', ports, coreBuild: 'production' })).toEqual(['--port', '12480', '--use-dummy-device', '--crash-log', path.join('/s/run', 'home', 'Library', 'Logs'), '--check-only']);
  });

  it('without a node folder the PATH is the fixed one', () => {
    expect(plan.buildProofEnv({ scratch: '/s/run', ports, coreBuild: 'lab' }).PATH).toBe(plan.FIXED_PATH);
  });
});

describe('steps and judging', () => {
  it('covers S1-S7, the batch retry, close/reopen, isolation and teardown, in order', () => {
    const ids = plan.PROOF_STEPS.map((s) => s.id);
    expect(ids[0]).toBe('preflight');
    expect(ids.slice(-2)).toEqual(['isolation', 'teardown']);
    for (const id of ['launch', 'identity', 'project-new', 'scene-create', 'track-add-app', 'midi-write', 'mix', 'undo-redo', 'app-data', 'panel-data', 'lyrics', 'arrangement-undo', 'batch-retry', 'close-reopen']) {
      expect(ids).toContain(id);
    }
    expect(new Set(plan.PROOF_STEPS.map((s) => s.slice))).toEqual(new Set(['P5', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S-504']));
  });

  it('--only / --skip never drop preflight, launch, isolation or teardown', () => {
    expect(plan.selectSteps(['mix'], []).map((s) => s.id)).toEqual(['preflight', 'launch', 'mix', 'isolation', 'teardown']);
    expect(plan.selectSteps(null, ['launch', 'batch-retry']).map((s) => s.id)).toContain('launch');
    expect(plan.selectSteps(null, ['batch-retry']).map((s) => s.id)).not.toContain('batch-retry');
  });

  it('a GAP is only the named typed refusal; anything else on a gap step is a FAIL', () => {
    const gap = plan.PROOF_STEPS.find((s) => s.expect === 'gap') as Step;
    expect(gap.id).toBe('track-add-app');
    expect(plan.judgeStep(gap, { ok: false, code: 'unsupported_in_core_project' })).toBe('GAP');
    expect(plan.judgeStep(gap, { ok: false, code: 'ENGINE_ERROR' })).toBe('FAIL');
    expect(plan.judgeStep(gap, { ok: true })).toBe('PASS');
    const pass = plan.PROOF_STEPS.find((s) => s.id === 'mix') as Step;
    expect(plan.judgeStep(pass, { ok: true })).toBe('PASS');
    expect(plan.judgeStep(pass, { ok: false, code: 'unsupported_in_core_project' })).toBe('FAIL');
    expect(plan.judgeStep(pass, { skipped: 'no track' })).toBe('SKIP');
    expect(plan.judgeStep(pass, { timedOut: true })).toBe('TIMEOUT');
  });

  it('the run is green unless a step FAILed or timed out', () => {
    expect(plan.verdictOf([{ id: 'a', verdict: 'PASS' }, { id: 'b', verdict: 'GAP' }, { id: 'c', verdict: 'SKIP' }])).toEqual({ green: true, failed: [] });
    expect(plan.verdictOf([{ id: 'a', verdict: 'FAIL' }, { id: 'b', verdict: 'TIMEOUT' }])).toEqual({ green: false, failed: ['a', 'b'] });
    expect(plan.formatResults([{ id: 'mix', slice: 'S4', verdict: 'PASS', ms: 12, detail: 'ok' }])).toMatch(/^PASS\s+mix\s+S4\s+12 ms {2}ok$/);
  });

  it('a dry-run plan names the binary, the scratch home, the ports, the env and every step', () => {
    const o = opts({ dryRun: true });
    const text = plan.describePlan(o, { coreBuild: 'lab', checkExit: 0, appBuilt: true }, plan.buildProofEnv({ scratch: o.scratch, ports: o.ports, coreBuild: 'lab' }));
    expect(text).toContain('/x/sas-core (lab build, --check-only exit 0)');
    expect(plan.describePlan(o, { coreBuild: null, appBuilt: true }, {})).toContain('not run: a dry run spawns nothing');
    expect(text).toContain('engine 12480, api 27681, mcp 29181');
    expect(text).toContain('SAS_ENGINE_IMPL=core-only');
    expect(text).toContain('track-add-app [S4] dsl_track_create on a core project (expected gap: unsupported_in_core_project)');
  });
});
