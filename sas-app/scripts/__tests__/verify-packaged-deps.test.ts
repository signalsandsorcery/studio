/**
 * @jest-environment node
 *
 * S-070: the packaged app must contain every `file:` dependency's runtime
 * entry — above all the arranger contract's gitignored dist/index.cjs, which
 * the main process requires on launch. The check runs in electron-builder's
 * afterPack hook for every packaged build; these tests prove it reads a REAL
 * asar (built with @electron/asar, electron-builder's own writer) and fails
 * when the contract dist is missing.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { removeTempDir } from '../../src/test/helpers/remove-temp-dir';
import { wholeAsar } from '../../src/test/helpers/whole-asar';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const guard = require('../verify-packaged-deps') as {
  requiredRuntimeEntries(appRoot: string): string[];
  readAsarHeader(asarPath: string): unknown;
  asarHasFile(header: unknown, relPath: string): boolean;
  missingRuntimeEntries(resourcesDir: string, entries: string[]): string[];
  assertPackagedRuntimeDeps(resourcesDir: string, appRoot: string): string[];
  packagedNativeFiles(resourcesDir: string, pkg: string): string[] | null;
  assertBetterSqlite3Packaged(resourcesDir: string, platform: string, arch: string): string;
  binaryTarget(file: string): string;
  foreignNativeAddons(resourcesDir: string, platform: string, arch: string): string[];
  assertNativeAddonsForTarget(resourcesDir: string, platform: string, arch: string): void;
};
// eslint-disable-next-line @typescript-eslint/no-var-requires
const asar = require('@electron/asar') as {
  createPackage(src: string, dest: string): Promise<void>;
  createPackageWithOptions(src: string, dest: string, options: { unpack?: string }): Promise<void>;
  extractFile(archive: string, member: string): Buffer;
};

const APP_ROOT = path.resolve(__dirname, '..', '..');
const CONTRACT_ENTRY = 'node_modules/@signalsandsorcery/arranger-contract/dist/index.cjs';
const BS3 = 'node_modules/better-sqlite3';
/** better-sqlite3 13.2.0 ships these 8 prebuilds. */
const ALL_PREBUILDS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'linuxmusl-arm64', 'linuxmusl-x64', 'win32-arm64', 'win32-x64'].map(
  (t) => `${BS3}/prebuilds/${t}.node`
);

/** A minimal native-binary header for the target named in `file`'s path (darwin-arm64 when none is). */
function nodeBytes(file: string): Buffer {
  const t = /(darwin|linuxmusl|linux|win32)-(x64|arm64|ia32)/.exec(file);
  const [plat, arch] = t ? [t[1], t[2]] : ['darwin', 'arm64'];
  if (plat === 'darwin') {
    const b = Buffer.alloc(32);
    b.writeUInt32LE(0xfeedfacf, 0);
    b.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
    return b;
  }
  if (plat === 'win32') {
    const b = Buffer.alloc(0x80);
    b.write('MZ', 0, 'latin1');
    b.writeUInt32LE(0x40, 0x3c);
    b.write('PE\0\0', 0x40, 'latin1');
    b.writeUInt16LE({ x64: 0x8664, arm64: 0xaa64, ia32: 0x14c }[arch] as number, 0x44);
    return b;
  }
  const b = Buffer.alloc(64);
  b.writeUInt32BE(0x7f454c46, 0);
  b.writeUInt16LE(arch === 'arm64' ? 0xb7 : 0x3e, 18);
  return b;
}

let tmp: string;
let sdkStage: string;
const realCheck = guard.assertPackagedRuntimeDeps;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'packaged-deps-'));
  sdkStage = path.resolve(APP_ROOT, '../sas-plugin-sdk');
  if (process.env.SAS_TEST_STAGED_SDK === '1') return;

  // Keep the real manifest and afterPack checks. Supply only the missing generated
  // SDK output under the test's private producer root on a source-only checkout.
  const producer = path.join(tmp, 'fixture-producer');
  const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
  const manifest = fs.readFileSync(path.join(sdkStage, 'package.json'), 'utf8');
  sdkStage = path.join(producer, 'sdk');
  fs.mkdirSync(path.join(sdkStage, 'dist'), {recursive:true});
  fs.writeFileSync(path.join(sdkStage, 'package.json'), manifest);
  for (const name of ['index', 'song-lyrics', 'track-onsets', 'url-text']) {
    fs.writeFileSync(path.join(sdkStage, 'dist', name+'.js'), 'module.exports = '+JSON.stringify(name));
  }
  for (const [name, spec] of Object.entries(pkg.dependencies)) {
    if (typeof spec === 'string' && spec.startsWith('file:')) {
      pkg.dependencies[name] = name === '@signalsandsorcery/plugin-sdk'
        ? 'file:./sdk' : 'file:'+path.resolve(APP_ROOT,spec.slice(5));
    }
  }
  fs.writeFileSync(path.join(producer, 'package.json'),JSON.stringify(pkg));
  // The hook normally derives this path from __dirname. Redirect that root only.
  jest.spyOn(guard, 'assertPackagedRuntimeDeps').mockImplementation((resources, root) =>
    realCheck(resources, root === APP_ROOT ? producer : root));
});
afterEach(() => {
  jest.restoreAllMocks();
  removeTempDir(tmp);
});

/** Lay out an app dir holding `entries` (plus package.json), pack it to <resources>/app.asar. */
async function packApp(entries: Array<string | [string, string]>, resources = path.join(tmp, 'resources'), unpack?: string): Promise<string> {
  const appDir = fs.mkdtempSync(path.join(tmp, 'app-src-')); // fresh per pack: no stale entries, nothing to delete mid-test
  fs.writeFileSync(path.join(appDir, 'package.json'), '{"name":"x"}');
  for (const entry of entries) {
    const [member, content] = typeof entry === 'string' ? [entry, '// built\n'] : entry;
    const file = path.join(appDir, ...member.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const sdkPrefix = 'node_modules/@signalsandsorcery/plugin-sdk/';
    if (typeof entry === 'string' && member.startsWith(sdkPrefix)) {
      const stage = sdkStage;
      fs.copyFileSync(path.join(stage, member.slice(sdkPrefix.length)), file);
      fs.copyFileSync(path.join(stage, 'package.json'), path.join(appDir, sdkPrefix, 'package.json'));
    } else {
      fs.writeFileSync(file, member.endsWith('.node') ? nodeBytes(member) : content);
    }
  }
  fs.mkdirSync(resources, { recursive: true });
  if (unpack) await asar.createPackageWithOptions(appDir, path.join(resources, 'app.asar'), { unpack });
  else await asar.createPackage(appDir, path.join(resources, 'app.asar'));
  await wholeAsar(path.join(resources, 'app.asar'));
  return resources;
}

const ROOT_EXPRESS = 'node_modules/express';
const BRIDGE_EXPRESS = 'node_modules/@errantry/electron-bridge/node_modules/express';

function assertCandidateExpress(archive: string): void {
  const header = guard.readAsarHeader(archive);
  for (const [dir, major] of [[ROOT_EXPRESS, '5'], [BRIDGE_EXPRESS, '4']] as const) {
    const manifest = `${dir}/package.json`;
    if (!guard.asarHasFile(header, manifest)) throw new Error(`Missing packaged manifest: ${manifest}`);
    const pkg: { name?: unknown; version?: unknown; main?: unknown } = JSON.parse(asar.extractFile(archive, path.normalize(manifest)).toString('utf8'));
    if (pkg.name !== 'express' || typeof pkg.version !== 'string' || pkg.version.split('.')[0] !== major) {
      throw new Error(`${manifest}: expected express major ${major}, found ${String(pkg.name)} ${String(pkg.version)}`);
    }
    const main = typeof pkg.main === 'string' && pkg.main ? pkg.main : 'index.js';
    const entry = path.posix.join(dir, main);
    if (!entry.startsWith(`${dir}/`) || !guard.asarHasFile(header, entry)) {
      throw new Error(`Missing packaged Express entry: ${entry}`);
    }
  }
}

describe('offline candidate Express layout', () => {
  async function packExpress(bridgeVersion?: string): Promise<string> {
    const root: [string, string] = [`${ROOT_EXPRESS}/package.json`, JSON.stringify({ name: 'express', version: '5.2.1' })];
    const entries: Array<string | [string, string]> = [root, `${ROOT_EXPRESS}/index.js`];
    if (bridgeVersion) {
      entries.push([`${BRIDGE_EXPRESS}/package.json`, JSON.stringify({ name: 'express', version: bridgeVersion })]);
      entries.push(`${BRIDGE_EXPRESS}/index.js`);
    }
    return path.join(await packApp(entries), 'app.asar');
  }

  it('accepts root Express 5 and bridge-local Express 4', async () => {
    assertCandidateExpress(await packExpress('4.22.1'));
  });

  it('rejects missing bridge-local Express even when root Express is present', async () => {
    const archive = await packExpress();
    expect(() => assertCandidateExpress(archive)).toThrow(`Missing packaged manifest: ${BRIDGE_EXPRESS}/package.json`);
  });

  it('rejects Express 5 at the bridge-local path', async () => {
    const archive = await packExpress('5.2.1');
    expect(() => assertCandidateExpress(archive)).toThrow(`${BRIDGE_EXPRESS}/package.json: expected express major 4, found express 5.2.1`);
  });

  // Set this to a staged app.asar to check that exact offline candidate in the same suite.
  const candidateAsar = process.env.SAS_OFFLINE_CANDIDATE_ASAR;
  if (candidateAsar) {
    it('checks the supplied staged candidate', () => assertCandidateExpress(candidateAsar));
  }
});

describe('verify-packaged-deps (afterPack guard)', () => {
  it("requires every packaged file: dependency's main — the contract's CJS dist included, devDependencies not", () => {
    const entries = guard.requiredRuntimeEntries(APP_ROOT);
    expect(entries).toContain(CONTRACT_ENTRY);
    expect(entries.some((e) => e.startsWith('node_modules/@signalsandsorcery/plugin-sdk/'))).toBe(true);
    // @errantry/electron-bridge is a production dependency (it ships); @errantry/core is dev-only (never ships).
    expect(entries.some((e) => e.startsWith('node_modules/@errantry/electron-bridge/'))).toBe(true);
    expect(entries.some((e) => e.startsWith('node_modules/@errantry/core/'))).toBe(false);
  });

  it.each(['song-lyrics', 'track-onsets', 'url-text'])('rejects a missing SDK subpath required by main: %s', async name => {
    const entry = `node_modules/@signalsandsorcery/plugin-sdk/dist/${name}.js`;
    const entries = guard.requiredRuntimeEntries(APP_ROOT);
    const resources = await packApp(entries.filter(file => file !== entry));
    expect(() => guard.assertPackagedRuntimeDeps(resources, APP_ROOT)).toThrow(entry);
  });

  it('rejects absent and incomplete SDK manifests before validating the archive', () => {
    const root = path.join(tmp, 'workspace');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      dependencies: { '@signalsandsorcery/plugin-sdk': 'file:./sdk' },
    }));
    expect(() => guard.requiredRuntimeEntries(root)).toThrow('Missing SDK manifest');
    fs.mkdirSync(path.join(root, 'sdk'));
    fs.writeFileSync(path.join(root, 'sdk', 'package.json'), '{}');
    expect(() => guard.requiredRuntimeEntries(root)).toThrow('Missing or invalid SDK CommonJS entry: ./song-lyrics');
  });

  it('passes on a real asar that contains every runtime entry', async () => {
    const entries = guard.requiredRuntimeEntries(APP_ROOT);
    const resources = await packApp(entries);
    expect(guard.missingRuntimeEntries(resources, entries)).toEqual([]);
    expect(guard.assertPackagedRuntimeDeps(resources, APP_ROOT)).toEqual(entries);
  });

  it('FAILS the build when the contract dist is missing from the asar', async () => {
    const entries = guard.requiredRuntimeEntries(APP_ROOT);
    // The contract package is there, but its (gitignored) dist was never built.
    const resources = await packApp([
      ...entries.filter((e) => e !== CONTRACT_ENTRY),
      'node_modules/@signalsandsorcery/arranger-contract/package.json',
      'node_modules/@signalsandsorcery/arranger-contract/src/index.ts',
    ]);
    expect(guard.missingRuntimeEntries(resources, entries)).toEqual([CONTRACT_ENTRY]);
    expect(() => guard.assertPackagedRuntimeDeps(resources, APP_ROOT)).toThrow(
      /arranger-contract\/dist\/index\.cjs/
    );
  });

  it('never mistakes a directory for the entry file', async () => {
    const resources = await packApp(['node_modules/pkg/dist/index.cjs/inner.js']);
    const header = guard.readAsarHeader(path.join(resources, 'app.asar'));
    expect(guard.asarHasFile(header, 'node_modules/pkg/dist/index.cjs')).toBe(false);
    expect(guard.asarHasFile(header, 'node_modules/pkg/dist/index.cjs/inner.js')).toBe(true);
  });

  it('reads an unpacked (asar: false) app directory too', () => {
    const resources = path.join(tmp, 'resources');
    const file = path.join(resources, 'app', ...CONTRACT_ENTRY.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    expect(guard.missingRuntimeEntries(resources, [CONTRACT_ENTRY])).toEqual([]);
    expect(guard.missingRuntimeEntries(resources, ['node_modules/x/dist/index.js'])).toEqual([
      'node_modules/x/dist/index.js',
    ]);
  });

  it('is wired: the afterPack hook itself fails a package missing the contract dist', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const afterPack = require('../fix-python-framework') as {
      default(ctx: { appOutDir: string; arch: number; electronPlatformName: string }): Promise<void>;
    };
    const entries = guard.requiredRuntimeEntries(APP_ROOT);
    // A Windows-layout unpacked app: <out>/resources/app.asar.
    const packTo = async (files: string[]): Promise<string> => {
      // Packed straight into place: renaming a dir holding a just-written asar is refused on Windows.
      const out = path.join(tmp, `out-${files.length}`);
      await packApp([...files, `${BS3}/prebuilds/win32-x64.node`], path.join(out, 'resources'), '*.node');
      return out;
    };
    const broken = await packTo(entries.filter((e) => e !== CONTRACT_ENTRY));
    await expect(
      afterPack.default({ appOutDir: broken, arch: 1, electronPlatformName: 'win32' })
    ).rejects.toThrow(/arranger-contract\/dist\/index\.cjs/);
    const complete = await packTo(entries);
    await expect(
      afterPack.default({ appOutDir: complete, arch: 1, electronPlatformName: 'win32' })
    ).resolves.toBeUndefined();
  });

  it('the contract ships as a dependency, and no files pattern excludes node_modules', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      devDependencies?: Record<string, string>;
      build: { afterPack: string; files: string[] };
    };
    expect(pkg.dependencies['@signalsandsorcery/arranger-contract']).toMatch(/^file:/);
    expect(pkg.devDependencies?.['@signalsandsorcery/arranger-contract']).toBeUndefined();
    expect(path.basename(pkg.build.afterPack)).toBe('release-after-pack.js');
    expect(fs.readFileSync(path.join(__dirname, '../release-after-pack.js'), 'utf8')).toContain("await require('./fix-python-framework').default(context)");
    expect(pkg.build.files.filter((f) => f.startsWith('!') && /node_modules/.test(f))).toEqual([]);
  });
});

describe('verify-packaged-deps: better-sqlite3 ships only its own prebuild (afterPack)', () => {
  it('passes when exactly the target prebuild is unpacked', async () => {
    const resources = await packApp([`${BS3}/lib/index.js`, `${BS3}/prebuilds/darwin-arm64.node`], undefined, '*.node');
    expect(guard.packagedNativeFiles(resources, 'better-sqlite3')).toEqual(['prebuilds/darwin-arm64.node']);
    expect(guard.assertBetterSqlite3Packaged(resources, 'darwin', 'arm64')).toBe('prebuilds/darwin-arm64.node');
  });

  it('FAILS on the unfiltered package: all 8 prebuilds, darwin-x64 (x86_64 Mach-O) included', async () => {
    const resources = await packApp([`${BS3}/lib/index.js`, ...ALL_PREBUILDS], undefined, '*.node');
    expect(() => guard.assertBetterSqlite3Packaged(resources, 'darwin', 'arm64')).toThrow(
      /must ship exactly prebuilds\/darwin-arm64\.node \(unpacked\) for darwin-arm64; found: .*prebuilds\/darwin-x64\.node.*build\.mac\.files/
    );
  });

  it('FAILS on a wrong target only, on a stray compiled build/Release addon, and on a missing package', async () => {
    const wrong = await packApp([`${BS3}/prebuilds/darwin-x64.node`], path.join(tmp, 'r1'), '*.node');
    expect(() => guard.assertBetterSqlite3Packaged(wrong, 'darwin', 'arm64')).toThrow(/found: prebuilds\/darwin-x64\.node/);
    const stray = await packApp(
      [`${BS3}/prebuilds/darwin-arm64.node`, `${BS3}/build/Release/better_sqlite3.node`],
      path.join(tmp, 'r2'),
      '*.node'
    );
    expect(() => guard.assertBetterSqlite3Packaged(stray, 'darwin', 'arm64')).toThrow(/build\/Release\/better_sqlite3\.node/);
    const none = await packApp(['node_modules/other/index.js'], path.join(tmp, 'r3'));
    expect(() => guard.assertBetterSqlite3Packaged(none, 'darwin', 'arm64')).toThrow(/better-sqlite3 is missing/);
  });

  it('FAILS when the addon stayed inside the asar (it cannot load from there)', async () => {
    const resources = await packApp([`${BS3}/prebuilds/darwin-arm64.node`]);
    expect(() => guard.assertBetterSqlite3Packaged(resources, 'darwin', 'arm64')).toThrow(/inside the asar, not unpacked/);
  });

  it('uses the target of the build: win32-x64 on the Windows package', async () => {
    const resources = await packApp([`${BS3}/prebuilds/win32-x64.node`], undefined, '*.node');
    expect(guard.assertBetterSqlite3Packaged(resources, 'win32', 'x64')).toBe('prebuilds/win32-x64.node');
    expect(() => guard.assertBetterSqlite3Packaged(resources, 'darwin', 'arm64')).toThrow(/found: prebuilds\/win32-x64\.node/);
  });

  it('reads an unpacked (asar: false) app directory too', () => {
    const resources = path.join(tmp, 'resources');
    for (const f of [`${BS3}/prebuilds/darwin-arm64.node`, `${BS3}/prebuilds/linux-x64.node`]) {
      const file = path.join(resources, 'app', ...f.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, nodeBytes(f));
    }
    expect(() => guard.assertBetterSqlite3Packaged(resources, 'darwin', 'arm64')).toThrow(/linux-x64/);
    expect(guard.foreignNativeAddons(resources, 'darwin', 'arm64')).toEqual([`${BS3}/prebuilds/linux-x64.node (linux-x64)`]);
  });

  it('is wired: the afterPack hook itself fails a package that carries every prebuild', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const afterPack = require('../fix-python-framework') as {
      default(ctx: { appOutDir: string; arch: number; electronPlatformName: string }): Promise<void>;
    };
    const out = path.join(tmp, 'out-all-prebuilds');
    await packApp([...guard.requiredRuntimeEntries(APP_ROOT), ...ALL_PREBUILDS], path.join(out, 'resources'), '*.node');
    await expect(afterPack.default({ appOutDir: out, arch: 1, electronPlatformName: 'win32' })).rejects.toThrow(
      /must ship exactly prebuilds\/win32-x64\.node/
    );
  });

  it('package.json excludes every other prebuild per platform, and nothing else from node_modules', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as {
      build: Record<string, { files?: string[] }>;
    };
    for (const [sec, keep] of [['mac', 'darwin-arm64'], ['win', 'win32-x64'], ['linux', 'linux-x64']]) {
      expect(pkg.build[sec].files).toEqual([
        'package.json', // A positive matcher prevents electron-builder from including the whole app directory.
        `!node_modules/better-sqlite3/prebuilds/!(${keep}).node`,
        `!node_modules/{bufferutil,utf-8-validate}/prebuilds/!(${keep})/**`,
      ]);
    }
  });
});

describe('verify-packaged-deps: every packaged native addon is for the build target (afterPack)', () => {
  it("reads the target from the binary's header: the tree's real better-sqlite3 prebuilds", () => {
    const dir = path.join(APP_ROOT, 'node_modules', 'better-sqlite3', 'prebuilds');
    const want: Record<string, string> = {
      'darwin-arm64': 'darwin-arm64', 'darwin-x64': 'darwin-x64', 'linux-x64': 'linux-x64', 'linux-arm64': 'linux-arm64',
      'linuxmusl-x64': 'linux-x64', 'win32-x64': 'win32-x64', 'win32-arm64': 'win32-arm64',
    };
    for (const [file, target] of Object.entries(want)) expect([file, guard.binaryTarget(path.join(dir, `${file}.node`))]).toEqual([file, target]);
    const text = path.join(tmp, 'x.node');
    fs.writeFileSync(text, 'not a binary');
    expect(guard.binaryTarget(text)).toBe('unknown');
  });

  it('FAILS on a bufferutil / utf-8-validate darwin-x64 prebuild, passes when only arm64 ships', async () => {
    const arm = ['node_modules/bufferutil/prebuilds/darwin-arm64/bufferutil.node', 'node_modules/utf-8-validate/build/Release/validation.node', `${BS3}/prebuilds/darwin-arm64.node`];
    const ok = await packApp(arm, path.join(tmp, 'ok'), '*.node');
    expect(guard.foreignNativeAddons(ok, 'darwin', 'arm64')).toEqual([]);
    expect(() => guard.assertNativeAddonsForTarget(ok, 'darwin', 'arm64')).not.toThrow();
    const x64 = 'node_modules/bufferutil/prebuilds/darwin-x64/bufferutil.node';
    const bad = await packApp([...arm, x64, 'node_modules/utf-8-validate/prebuilds/win32-ia32/utf-8-validate.node'], path.join(tmp, 'bad'), '*.node');
    expect(guard.foreignNativeAddons(bad, 'darwin', 'arm64')).toEqual([
      `${x64} (darwin-x64)`,
      'node_modules/utf-8-validate/prebuilds/win32-ia32/utf-8-validate.node (win32-ia32)',
    ]);
    expect(() => guard.assertNativeAddonsForTarget(bad, 'darwin', 'arm64')).toThrow(/2 packaged native addons are not for darwin-arm64:[\s\S]*darwin-x64[\s\S]*build\.mac\.files/);
  });

  it('is wired: the afterPack hook fails a Windows package carrying a mac addon', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const afterPack = require('../fix-python-framework') as {
      default(ctx: { appOutDir: string; arch: number; electronPlatformName: string }): Promise<void>;
    };
    const out = path.join(tmp, 'out-mac-addon');
    await packApp(
      [...guard.requiredRuntimeEntries(APP_ROOT), `${BS3}/prebuilds/win32-x64.node`, 'node_modules/bufferutil/prebuilds/darwin-x64/bufferutil.node'],
      path.join(out, 'resources'),
      '*.node'
    );
    await expect(afterPack.default({ appOutDir: out, arch: 1, electronPlatformName: 'win32' })).rejects.toThrow(
      /not for win32-x64:[\s\S]*bufferutil\.node \(darwin-x64\)/
    );
  });
});

describe('S-591C: the frozen v1 schema snapshot (convert test helper) is never shipped', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { minimatch } = require('minimatch') as { minimatch(p: string, pattern: string, opts?: { dot?: boolean }): boolean };
  const SNAPSHOT_DIR = 'src/main/services/convert/__tests__/helpers/v1-schema';
  const snapshotFiles = (): string[] => fs.readdirSync(path.join(APP_ROOT, SNAPSHOT_DIR)).map((f) => `${SNAPSHOT_DIR}/${f}`);
  type ExtraResource = string | { from: string; to?: string; filter?: string | string[] };
  type BuildSection = { files?: string[]; extraResources?: ExtraResource[] };
  const build = (): Record<string, BuildSection> & BuildSection =>
    (JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as { build: Record<string, BuildSection> & BuildSection }).build;

  it('the snapshot, its applier and its generator are where this guard looks', () => {
    expect(snapshotFiles().map((f) => path.basename(f)).sort()).toEqual(['apply-v1-schema.ts', 'generate-v1-schema.ts', 'v1-schema.sql']);
  });

  it('no build.files pattern (top level or per platform) matches it', () => {
    const b = build();
    const positive = [...(b.files ?? []), ...['mac', 'win', 'linux'].flatMap((s) => b[s]?.files ?? [])].filter((p) => !p.startsWith('!'));
    expect(positive.length).toBeGreaterThan(5);
    for (const f of snapshotFiles()) expect([f, positive.filter((p) => minimatch(f, p, { dot: true }))]).toEqual([f, []]);
  });

  it('no extraResources entry (top level or per platform) copies it', () => {
    const b = build();
    const extras = [...(b.extraResources ?? []), ...['mac', 'win', 'linux'].flatMap((s) => b[s]?.extraResources ?? [])];
    expect(extras.length).toBeGreaterThan(5);
    for (const f of snapshotFiles()) {
      for (const e of extras) {
        const from = typeof e === 'string' ? e : e.from;
        const filters = typeof e === 'string' || e.filter === undefined ? ['**/*'] : ([] as string[]).concat(e.filter);
        const rel = path.relative(path.resolve(APP_ROOT, from), path.join(APP_ROOT, f));
        const ships = !rel.startsWith('..') && filters.some((p) => minimatch(rel, p, { dot: true }));
        expect([f, from, ships]).toEqual([f, from, false]);
      }
    }
  });

  it('tsc never emits it into dist: tsconfig.main.json excludes __tests__ and no shipped source imports it', () => {
    const tsMain = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'tsconfig.main.json'), 'utf8')) as { include: string[]; exclude: string[] };
    expect(tsMain.exclude).toContain('**/__tests__/**');
    // D-879: the test-only helper tree src/test (create-test-database, the v1-partial fixtures) imports the snapshot.
    // It is never compiled into dist (no tsconfig.main.json include covers it) and never packaged (no build.files
    // pattern matches it), so the walk below skips it; these two lines are what make that skip safe.
    const testHelper = 'src/test/helpers/create-test-database.ts';
    expect(tsMain.include.filter((p) => minimatch(testHelper, p, { dot: true }))).toEqual([]);
    const b = build();
    const positive = [b, b.mac ?? {}, b.win ?? {}, b.linux ?? {}].flatMap((s) => s.files ?? []).filter((p) => !p.startsWith('!'));
    expect(positive.filter((p) => minimatch(testHelper, p, { dot: true }))).toEqual([]);
    const importers: string[] = [];
    const walk = (dir: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== '__tests__' && e.name !== 'node_modules' && path.relative(APP_ROOT, p) !== path.join('src', 'test')) walk(p);
        } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name) && !/\.test\.(ts|tsx|js)$/.test(e.name) && /v1-schema/.test(fs.readFileSync(p, 'utf8'))) {
          importers.push(path.relative(APP_ROOT, p));
        }
      }
    };
    walk(path.join(APP_ROOT, 'src'));
    expect(importers).toEqual([]);
  });
});

describe('Desktop SDK payload parity with staging', () => {
  const sdk = 'node_modules/@signalsandsorcery/plugin-sdk';
  const variants = ['ok', 'missing manifest', 'wrong version', 'wrong module type', 'missing export',
    'wrong conditional order', 'swapped utility', 'empty main', 'wrong bytes', 'wrong main'];
  for (const layout of ['asar', 'loose']) {
    it.each(layout === 'asar' ? [...variants, 'unpacked', 'missing unpacked', 'orphan loose'] : variants)(layout + ' %s', async variant => {
      const app = path.join(tmp, 'producer');
      const stage = path.join(tmp, 'sdk');
      const manifest = {
        name: '@signalsandsorcery/plugin-sdk', version: '1.0.0', main: './dist/index.js', type: 'commonjs',
        exports: {} as Record<string, Record<string,string>>,
      };
      const members: Array<[string,string]> = [];
      fs.mkdirSync(app);
      fs.mkdirSync(path.join(stage, 'dist'), {recursive:true});
      fs.writeFileSync(path.join(app, 'package.json'),JSON.stringify({dependencies:{[manifest.name]:'file:../sdk'}}));
      for (const key of ['index','song-lyrics','track-onsets','url-text']) {
        const rel = 'dist/'+key+'.js';
        manifest.exports[key==='index'?'.':'./'+key] = {import:'./dist/'+key+'.mjs',require:'./'+rel};
        const bytes = 'module.exports = '+JSON.stringify(key);
        fs.writeFileSync(path.join(stage,rel),bytes);
        const changed = variant==='wrong bytes' && key==='track-onsets' ? 'module.exports = "stale"' :
          variant==='empty main' && key==='index' ? '' : bytes;
        members.push([sdk+'/'+rel,changed]);
      }
      fs.writeFileSync(path.join(stage,'package.json'),JSON.stringify(manifest));
      if (variant==='wrong main') manifest.main='./dist/song-lyrics.js';
      if (variant==='wrong version') manifest.version='0.9.0';
      if (variant==='wrong module type') manifest.type='module';
      if (variant==='missing export') delete manifest.exports['./url-text'];
      if (variant==='wrong conditional order') manifest.exports['./url-text']={default:'./dist/index.js',...manifest.exports['./url-text']};
      if (variant==='swapped utility') manifest.exports['./url-text'].require='./dist/song-lyrics.js';
      if (variant!=='missing manifest') members.push([sdk+'/package.json',JSON.stringify(manifest)]);
      const resources = path.join(tmp,'resources');
      if (layout==='asar') {
        const loose = path.join(resources, 'app.asar.unpacked', sdk, 'dist/url-text.js');
        await packApp(members, resources, variant.endsWith('unpacked') ? '*.js' : undefined);
        if (variant.endsWith('unpacked')) expect(fs.existsSync(loose)).toBe(true);
        if (variant==='missing unpacked') fs.renameSync(loose, loose+'.missing');
        if (variant==='orphan loose') {
          fs.mkdirSync(path.dirname(loose), {recursive:true});
          fs.copyFileSync(path.join(stage,'dist/url-text.js'),loose);
        }
      }
      else for (const [rel,data] of members) {
        const file = path.join(resources,'app',rel);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file,data);
      }
      const check = () => guard.assertPackagedRuntimeDeps(resources,app);
      if (variant==='ok' || variant==='unpacked') expect(check).not.toThrow();
      else expect(check).toThrow(/SDK/);
    });
  }
});
