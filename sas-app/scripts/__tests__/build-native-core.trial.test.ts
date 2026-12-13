/**
 * T0 (the trial path; Steve D-450 "Yes, dev tree only (Recommended)"): `npm run build:native:core` stages the
 * production core and the shipped plugin-host child into resources/sas-core/<arch>/, never as part of the default
 * build, and a staged core never rides into a release without SAS_SHIP_ENGINE_CORE=1. Temp dirs only; nothing is
 * built and the real resources tree is never read or written here.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HOST_CHILD_EDITOR_DYLIB, HOST_CHILD_EDITOR_DYLIBS, HOST_CHILD_NAME, checkEngineCore, checkHostChild } from '../verify-resources';
import * as appLookup from '../../src/main/services/core-plugin-host-path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const core = require('../build-native-core') as {
  planCoreStage: (
    env: NodeJS.ProcessEnv,
    host: { home: string; platform: string; arch: string; projectDir: string }
  ) => {
    supported: boolean;
    core: { repo: string; ref: string; worktree: string; fetch: { remote: string; branch: string } | null };
    child: { repo: string; ref: string; worktree: string; fetch: { remote: string; branch: string } | null };
    destDir: string;
    sources: Record<string, string>;
    childDist: string;
    coreBuild: { cwd: string; cmd: string; args: string[]; env: Record<string, string> };
    childBuild: { cwd: string; cmd: string; args: string[]; env: Record<string, string> };
  };
  stageFiles: (sources: Record<string, string>, destDir: string) => string[];
  STAGED_FILES: string[];
  childSources: (childDist: string) => Record<string, string>;
  CHILD_LAYOUTS: { host: string; editor: string }[];
  EDITOR_DYLIBS: string[];
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const contract = require('../rust-release-contract') as { NATIVE_FILES: string[]; EDITOR_DYLIBS: string[] };

const HOST = { home: '/Users/someone', platform: 'darwin', arch: 'arm64', projectDir: '/Users/someone/sas-platform/sas-app' };

describe('build:native:core (T0)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trial-core-stage-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('plans the pushed l2-package tip, the shipped child, and resources/sas-core/arm64 by default', () => {
    const plan = core.planCoreStage({}, HOST);
    expect(plan.supported).toBe(true);
    expect(plan.core).toEqual({
      repo: '/Users/someone/sas-lab/sas-engine-core',
      ref: 'origin/l2-package',
      worktree: '/Users/someone/sas-lab/wt/app-stage-core',
      // S-549 NIT 4: the pushed tip is fetched first
      fetch: { remote: 'origin', branch: 'l2-package' },
    });
    expect(plan.child.fetch).toEqual({ remote: 'origin', branch: 'main' });
    expect(plan.child.repo).toBe('/Users/someone/sas-lab/sas-host-child');
    expect(plan.child.ref).toBe('origin/main');
    expect(plan.destDir).toBe('/Users/someone/sas-platform/sas-app/resources/sas-core/arm64');
    // the core's only sanctioned production build, into a production-named target dir of its own
    expect(plan.coreBuild).toMatchObject({ cmd: 'bash', args: ['tools/build-production.sh'], cwd: plan.core.worktree });
    expect(path.basename(plan.coreBuild.env.SAS_PRODUCTION_TARGET_DIR)).toMatch(/production/);
    // the child's shipped build, in the lab env
    expect(plan.childBuild.args.join(' ')).toContain('tools/lab-env.sh && tools/build-shipped.sh');
    expect(plan.sources['sas-core']).toBe('/Users/someone/sas-lab/wt/app-stage-core/target-production/release/sas-core');
    // #583: the child's files come from its dist after its build (childSources picks the layout it wrote)
    expect(plan.childDist).toBe('/Users/someone/sas-lab/wt/app-stage-host-child/target.noindex/shipped/dist');
    expect(Object.keys(plan.sources).sort()).toEqual(['sas-core', 'sas-core.build-id']);
    // every build runs outside ~/sas-platform
    for (const p of [plan.core.worktree, plan.child.worktree, plan.coreBuild.cwd, plan.childBuild.cwd]) {
      expect(p.startsWith('/Users/someone/sas-lab/')).toBe(true);
    }
  });

  it('takes the repos, refs and stage root from the env', () => {
    const plan = core.planCoreStage(
      { SAS_CORE_REPO: '/r/core', SAS_CORE_REF: 'abc123', SAS_HOST_CHILD_REPO: '/r/child', SAS_HOST_CHILD_REF: 'def456', SAS_CORE_STAGE_ROOT: '/s' },
      HOST
    );
    expect(plan.core).toEqual({ repo: '/r/core', ref: 'abc123', worktree: '/s/app-stage-core', fetch: null });
    expect(plan.child).toEqual({ repo: '/r/child', ref: 'def456', worktree: '/s/app-stage-host-child', fetch: null });
    expect(core.planCoreStage({ SAS_CORE_NO_FETCH: '1' }, HOST).core.fetch).toBeNull();
  });

  it('is macOS arm64 only', () => {
    expect(core.planCoreStage({}, { ...HOST, platform: 'win32' }).supported).toBe(false);
    expect(core.planCoreStage({}, { ...HOST, arch: 'x64' }).supported).toBe(false);
  });

  it('stages the four files beside each other, each a fresh file (never through a link)', () => {
    const src = path.join(tmp, 'src');
    fs.mkdirSync(src);
    const sources: Record<string, string> = {};
    for (const name of core.STAGED_FILES) {
      sources[name] = path.join(src, name);
      fs.writeFileSync(sources[name], `new ${name}`);
    }
    const dest = path.join(tmp, 'resources', 'sas-core', 'arm64');
    fs.mkdirSync(dest, { recursive: true });
    // an older staged file that is a link: replaced by a real file, the link's target untouched
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.writeFileSync(elsewhere, 'keep me');
    fs.symlinkSync(elsewhere, path.join(dest, 'sas-core'));
    const staged = core.stageFiles(sources, dest);
    expect(staged.map((p) => path.basename(p))).toEqual(['sas-core', 'sas-core.build-id', 'sas-host-child', 'libsummoner_editor.dylib']);
    for (const p of staged) {
      expect(fs.lstatSync(p).isSymbolicLink()).toBe(false);
      expect(fs.readFileSync(p, 'utf-8')).toBe(`new ${path.basename(p)}`);
    }
    expect(fs.readFileSync(elsewhere, 'utf-8')).toBe('keep me');
    expect(fs.statSync(path.join(dest, 'sas-host-child')).mode & 0o111).not.toBe(0);
  });

  // #583: the two child dist layouts (post-rename first) and what each stages as.
  function coreBuilt(plan: ReturnType<typeof core.planCoreStage>): void {
    fs.mkdirSync(path.dirname(plan.sources['sas-core']), { recursive: true });
    fs.writeFileSync(plan.sources['sas-core'], 'core');
    fs.writeFileSync(plan.sources['sas-core.build-id'], 'id');
  }
  function dist(plan: ReturnType<typeof core.planCoreStage>, names: string[]): void {
    fs.mkdirSync(plan.childDist, { recursive: true });
    for (const n of names) fs.writeFileSync(path.join(plan.childDist, n), `${n} bytes`);
  }
  const tmpPlan = (): ReturnType<typeof core.planCoreStage> =>
    core.planCoreStage({ SAS_CORE_STAGE_ROOT: tmp }, { ...HOST, projectDir: path.join(tmp, 'app') });

  it('#583: installs the post-rename dist summoner-host as sas-host-child and keeps libsummoner_editor.dylib by name', () => {
    const plan = tmpPlan();
    coreBuilt(plan);
    dist(plan, ['summoner-host', 'libsummoner_editor.dylib']);
    const sources = { ...plan.sources, ...core.childSources(plan.childDist) };
    expect(sources['sas-host-child']).toBe(path.join(plan.childDist, 'summoner-host'));
    core.stageFiles(sources, plan.destDir);
    expect(fs.readdirSync(plan.destDir).sort()).toEqual(['libsummoner_editor.dylib', 'sas-core', 'sas-core.build-id', 'sas-host-child']);
    expect(fs.readFileSync(path.join(plan.destDir, 'sas-host-child'), 'utf-8')).toBe('summoner-host bytes');
    expect(fs.readFileSync(path.join(plan.destDir, 'libsummoner_editor.dylib'), 'utf-8')).toBe('libsummoner_editor.dylib bytes');
  });

  it('#583: a pre-rename dist (an older pinned child) stages its own names, sas-host-child + libsas_hc_editor.dylib', () => {
    const plan = tmpPlan();
    coreBuilt(plan);
    dist(plan, ['sas-host-child', 'libsas_hc_editor.dylib']);
    const sources = { ...plan.sources, ...core.childSources(plan.childDist) };
    expect(Object.keys(sources).sort()).toEqual(['libsas_hc_editor.dylib', 'sas-core', 'sas-core.build-id', 'sas-host-child']);
    // a post-rename editor from an earlier stage does not stay beside it: exactly one editor dylib
    fs.mkdirSync(plan.destDir, { recursive: true });
    fs.writeFileSync(path.join(plan.destDir, 'libsummoner_editor.dylib'), 'stale');
    core.stageFiles(sources, plan.destDir);
    expect(fs.readdirSync(plan.destDir).sort()).toEqual(['libsas_hc_editor.dylib', 'sas-core', 'sas-core.build-id', 'sas-host-child']);
    expect(fs.readFileSync(path.join(plan.destDir, 'sas-host-child'), 'utf-8')).toBe('sas-host-child bytes');
    // and back: the post-rename stage removes the old editor
    fs.rmSync(plan.childDist, { recursive: true });
    dist(plan, ['summoner-host', 'libsummoner_editor.dylib']);
    core.stageFiles({ ...plan.sources, ...core.childSources(plan.childDist) }, plan.destDir);
    expect(fs.readdirSync(plan.destDir).sort()).toEqual(['libsummoner_editor.dylib', 'sas-core', 'sas-core.build-id', 'sas-host-child']);
  });

  it.each([
    ['mixed (new host, old editor)', ['summoner-host', 'libsas_hc_editor.dylib']],
    ['mixed (old host, new editor)', ['sas-host-child', 'libsummoner_editor.dylib']],
    ['both layouts at once', ['summoner-host', 'libsummoner_editor.dylib', 'sas-host-child', 'libsas_hc_editor.dylib']],
    ['a layout plus an unknown file', ['summoner-host', 'libsummoner_editor.dylib', 'extra']],
    ['the host alone', ['summoner-host']],
    ['empty', []],
  ])('#583: a child dist that is %s is refused, naming what it holds', (_label, names) => {
    const plan = tmpPlan();
    dist(plan, names);
    expect(() => core.childSources(plan.childDist)).toThrow(/not exactly one known layout \(summoner-host \+ libsummoner_editor\.dylib, or sas-host-child \+ libsas_hc_editor\.dylib\)/);
  });

  it('#583: a missing child dist is refused', () => {
    expect(() => core.childSources(path.join(tmp, 'nope'))).toThrow(/dist is missing/);
  });

  it('#583: stage sources with two editor dylibs, or none, are refused before anything is copied', () => {
    const src = path.join(tmp, 'src');
    fs.mkdirSync(src);
    const files = ['sas-core', 'sas-core.build-id', 'sas-host-child', 'libsummoner_editor.dylib', 'libsas_hc_editor.dylib'];
    const sources: Record<string, string> = {};
    for (const n of files) {
      sources[n] = path.join(src, n);
      fs.writeFileSync(sources[n], n);
    }
    const dest = path.join(tmp, 'dest');
    expect(() => core.stageFiles(sources, dest)).toThrow(/one of libsummoner_editor\.dylib \/ libsas_hc_editor\.dylib/);
    const none = { ...sources };
    delete none['libsummoner_editor.dylib'];
    delete none['libsas_hc_editor.dylib'];
    expect(() => core.stageFiles(none, dest)).toThrow(/one of/);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('#583: one editor-dylib list everywhere (new first): the stager, the release contract, verify-resources, the app lookup, signIgnore', () => {
    // The shipped child dlopens its editor dylib beside its executable by its own output name (no load command), so the
    // bundle keeps that name; the host binary is installed under the app's name for it.
    expect(core.CHILD_LAYOUTS).toEqual([
      { host: 'summoner-host', editor: 'libsummoner_editor.dylib' },
      { host: 'sas-host-child', editor: 'libsas_hc_editor.dylib' },
    ]);
    const editors = ['libsummoner_editor.dylib', 'libsas_hc_editor.dylib'];
    expect(core.EDITOR_DYLIBS).toEqual(editors);
    expect([...HOST_CHILD_EDITOR_DYLIBS]).toEqual(editors);
    expect([...appLookup.HOST_CHILD_EDITOR_DYLIBS]).toEqual(editors);
    expect(contract.EDITOR_DYLIBS).toEqual(editors);
    expect(HOST_CHILD_EDITOR_DYLIB).toBe(editors[0]);
    expect(appLookup.HOST_CHILD_EDITOR_DYLIB).toBe(editors[0]);
    expect(appLookup.HOST_CHILD_BINARY).toBe(HOST_CHILD_NAME);
    expect(core.STAGED_FILES).toEqual(['sas-core', 'sas-core.build-id', HOST_CHILD_NAME, editors[0]]);
    expect(contract.NATIVE_FILES).toEqual(['sas-core', HOST_CHILD_NAME, editors[0]]);
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pkg = require('../../package.json') as { build: { mac: { signIgnore: string[] } } };
    const ignore = pkg.build.mac.signIgnore.map((r) => new RegExp(r)).find((r) => r.test('sas-core/arm64/sas-core'));
    expect(ignore).toBeDefined();
    for (const n of ['sas-core', HOST_CHILD_NAME, ...editors, 'sas-convert']) expect(ignore!.test(`sas-core/arm64/${n}`)).toBe(true);
    expect(ignore!.test('sas-core/arm64/summoner-host')).toBe(false);
    expect(ignore!.test('sas-core/arm64/libother.dylib')).toBe(false);
  });

  it('refuses to stage when a file was not built (nothing is copied)', () => {
    const dest = path.join(tmp, 'dest');
    const sources: Record<string, string> = {};
    for (const name of core.STAGED_FILES) sources[name] = path.join(tmp, 'missing', name);
    expect(() => core.stageFiles(sources, dest)).toThrow(/was not built/);
    expect(fs.existsSync(dest)).toBe(false);
  });

  it('is its own target: npm run build:native:core, never part of build:native (all)', () => {
    const appDir = path.join(__dirname, '..', '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf-8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['build:native:core']).toBe('node ./scripts/build-native.js --core');
    expect(pkg.scripts['build:native']).toBe('node ./scripts/build-native.js');
    const js = fs.readFileSync(path.join(appDir, 'scripts', 'build-native.js'), 'utf-8');
    // the --core route runs before the platform pipelines and only on its explicit flag
    expect(js.indexOf("args.includes('--core')")).toBeGreaterThan(0);
    expect(js.indexOf("args.includes('--core')")).toBeLessThan(js.indexOf("process.platform !== 'win32'"));
    const sh = fs.readFileSync(path.join(appDir, 'scripts', 'build-native.sh'), 'utf-8');
    expect(sh).not.toMatch(/sas-core|sas-host-child/);
  });

  describe('a staged core ships only through the Rust release contract (P2: readiness replaced the ship gate)', () => {
    function stageLayout(): string {
      const resources = path.join(tmp, 'resources');
      const dir = path.join(resources, 'sas-core', 'arm64');
      fs.mkdirSync(dir, { recursive: true });
      for (const name of core.STAGED_FILES) fs.writeFileSync(path.join(dir, name), name);
      return resources;
    }

    it('the old SAS_SHIP_ENGINE_CORE ship gate is gone (scripts/engine-core-ship-gate.js deleted, nothing calls it)', () => {
      expect(fs.existsSync(path.join(__dirname, '..', 'engine-core-ship-gate.js'))).toBe(false);
      for (const f of ['release.js', 'build-dmg-alt.sh', 'build-native-core.js', 'finish-release.js']) {
        expect(fs.readFileSync(path.join(__dirname, '..', f), 'utf-8')).not.toContain('engine-core-ship-gate');
      }
      const pkg = fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8');
      expect(pkg).not.toContain('engine-core-ship-gate');
    });

    it('release.js refuses before any build step, so nothing staged reaches a DMG', () => {
      const release = fs.readFileSync(path.join(__dirname, '..', 'release.js'), 'utf-8');
      const body = release.slice(release.indexOf('async buildDMG()'));
      const gateAt = body.indexOf('contract.assertReleaseResources(');
      expect(gateAt).toBeGreaterThan(0);
      for (const step of ['npm run build:deps', 'npm run build', 'npm run dist:mac:dmg']) {
        expect(gateAt).toBeLessThan(body.indexOf(step));
      }
      expect(body.slice(0, body.indexOf('npm run build:deps'))).toContain('contract.assertReleaseResources(APP_ROOT)');
    });

    it('S-549 S4: every npm script that can run electron-builder passes the gate (or verify-resources) first', () => {
      const appDir = path.join(__dirname, '..', '..');
      const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf-8')) as { scripts: Record<string, string> };
      const shPacks = (cmd: string): boolean => {
        const m = /\.\/scripts\/([\w.-]+\.sh)/.exec(cmd);
        if (!m) return false;
        const body = fs.readFileSync(path.join(appDir, 'scripts', m[1]), 'utf-8');
        return /electron-builder --|npx electron-builder/.test(body) && !/rust-release-contract\.js[^\n]*\n[\s\S]*electron-builder/.test(body);
      };
      const ungated: string[] = [];
      for (const [name, cmd] of Object.entries(pkg.scripts)) {
        // `electron-builder install-app-deps` (postinstall) rebuilds native modules; it never packs resources
        const packs = /(^|&&\s*)electron-builder\b(?! install-app-deps)/.test(cmd) || shPacks(cmd);
        if (!packs) continue;
        const guarded = cmd.startsWith('node scripts/rust-release-contract.js && ') || cmd.startsWith('npm run verify-resources && ');
        if (!guarded) ungated.push(name);
      }
      expect(ungated).toEqual([]);
      for (const name of ['dist:mac:dir', 'dist:mac:zip', 'dist:prod', 'dist:prod:old', 'dist:local-test', 'build:prod:dmg']) {
        expect(pkg.scripts[name].startsWith('node scripts/rust-release-contract.js && ')).toBe(true);
      }
    });

    it('S-549 S4: release.js refuses at the top of run(), before the git preflight, the tests and the version bump', () => {
      const release = fs.readFileSync(path.join(__dirname, '..', 'release.js'), 'utf-8');
      const run = release.slice(release.indexOf('  async run() {'));
      const gateAt = run.indexOf('contract.assertReadiness(');
      expect(gateAt).toBeGreaterThan(0);
      for (const later of ['this.preflightGitRepo(', 'await this.runTests()', 'this.bumpVersion(']) {
        expect(run.indexOf(later)).toBeGreaterThan(gateAt);
      }
      expect(run).not.toContain('SAS_SHIP_ENGINE_CORE');
      expect(run).not.toContain('process.exit(');
    });

    it('verify-resources FAILs the staged folder the same way', () => {
      const resources = stageLayout();
      expect(checkEngineCore(false, resources, {}).some((r) => r.status === 'FAIL' && r.message.includes('would ship'))).toBe(true);
    });
  });

  describe('verify-resources: the plugin-host child is sas-host-child (the C2 swap)', () => {
    const lab = '/Users/someone/sas-lab';

    it('WARNs when no child is staged', () => {
      const r = checkHostChild(tmp, 'arm64', lab);
      expect(r).toHaveLength(1);
      expect(r[0]).toMatchObject({ status: 'WARN' });
      expect(r[0].message).toContain(HOST_CHILD_NAME);
    });

    it('PASSes the shipped child with its editor dylib beside it', () => {
      fs.writeFileSync(path.join(tmp, HOST_CHILD_NAME), 'shipped child bytes');
      fs.writeFileSync(path.join(tmp, HOST_CHILD_EDITOR_DYLIB), 'dylib');
      const r = checkHostChild(tmp, 'arm64', lab, 'darwin');
      expect(r.filter((x) => x.status !== 'PASS')).toEqual([]);
      expect(r).toHaveLength(2);
    });

    it('#583: PASSes a pre-rename child with libsas_hc_editor.dylib; FAILs both editor names at once', () => {
      fs.writeFileSync(path.join(tmp, HOST_CHILD_NAME), 'shipped child bytes');
      fs.writeFileSync(path.join(tmp, 'libsas_hc_editor.dylib'), 'old dylib');
      const r = checkHostChild(tmp, 'arm64', lab, 'darwin');
      expect(r.filter((x) => x.status !== 'PASS')).toEqual([]);
      expect(r[1].message).toContain('libsas_hc_editor.dylib');
      fs.writeFileSync(path.join(tmp, 'libsummoner_editor.dylib'), 'new dylib');
      expect(checkHostChild(tmp, 'arm64', lab, 'darwin').filter((x) => x.status === 'FAIL').map((x) => x.message)).toEqual([
        expect.stringMatching(/both libsummoner_editor\.dylib and libsas_hc_editor\.dylib .*exactly one/),
      ]);
    });

    it('FAILs a child without its editor dylib', () => {
      fs.writeFileSync(path.join(tmp, HOST_CHILD_NAME), 'shipped child bytes');
      expect(checkHostChild(tmp, 'arm64', lab, 'darwin').some((x) => x.status === 'FAIL' && x.message.includes(HOST_CHILD_EDITOR_DYLIB))).toBe(true);
    });

    it('Linux: PASSes the shipped child alone (no editor dylib on Linux)', () => {
      fs.writeFileSync(path.join(tmp, HOST_CHILD_NAME), 'shipped child bytes');
      const r = checkHostChild(tmp, 'x86_64', lab, 'linux');
      expect(r).toEqual([{ status: 'PASS', message: expect.stringContaining(HOST_CHILD_NAME) }]);
      expect(r.some((x) => x.message.includes(HOST_CHILD_EDITOR_DYLIB))).toBe(false);
    });

    it('FAILs a lab child (its lab root is compiled in)', () => {
      fs.writeFileSync(path.join(tmp, HOST_CHILD_NAME), `xx${lab}/home yy`);
      fs.writeFileSync(path.join(tmp, HOST_CHILD_EDITOR_DYLIB), 'dylib');
      expect(checkHostChild(tmp, 'arm64', lab).some((x) => x.status === 'FAIL' && x.message.includes('lab path'))).toBe(true);
    });

    it('FAILs the retired child name', () => {
      fs.writeFileSync(path.join(tmp, 'sas-plugin-host'), 'old');
      expect(checkHostChild(tmp, 'arm64', lab).some((x) => x.status === 'FAIL' && x.message.includes('sas-plugin-host'))).toBe(true);
    });
  });
});
