/**
 * @jest-environment node
 *
 * S-070: sas-app builds the arranger contract's gitignored dist before its own
 * build / typecheck / test / electron:dev whenever the dist is missing or
 * older than the contract's sources. These pin the staleness decision, the
 * workspace-root discovery (the contract's build tools live at sas-arranger's
 * root) and the npm wiring.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const script = require('../build-contract-dist') as {
  contractPackageDir(appRoot: string): string;
  linkedPackageDir(appRoot: string, name: string): string | null;
  ARRANGER_PACKAGES: string[];
  workspaceRootOf(dir: string): string | null;
  distStatus(pkgDir: string): 'missing' | 'stale' | 'fresh';
  OUTPUTS: string[];
};

const APP_ROOT = path.resolve(__dirname, '..', '..');

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-dist-'));
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

function write(rel: string, mtimeSec: number): void {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rel);
  fs.utimesSync(file, mtimeSec, mtimeSec);
}

describe('build-contract-dist', () => {
  it("finds the contract through sas-app's file: dependency, and its workspace root", () => {
    const dir = script.contractPackageDir(APP_ROOT);
    expect(dir).toBe(path.resolve(APP_ROOT, '..', 'sas-arranger', 'packages', 'contract'));
    expect(script.workspaceRootOf(dir)).toBe(path.resolve(APP_ROOT, '..', 'sas-arranger'));
  });

  it('also builds the arranger UI editor (a renderer devDependency) — after the contract it externalizes', () => {
    expect(script.ARRANGER_PACKAGES).toEqual(['@signalsandsorcery/arranger-contract', '@signalsandsorcery/arranger-ui']);
    const ui = script.linkedPackageDir(APP_ROOT, '@signalsandsorcery/arranger-ui');
    expect(ui).toBe(path.resolve(APP_ROOT, '..', 'sas-arranger', 'packages', 'ui'));
    expect(script.workspaceRootOf(ui as string)).toBe(path.resolve(APP_ROOT, '..', 'sas-arranger'));
    expect(script.linkedPackageDir(APP_ROOT, '@signalsandsorcery/not-linked')).toBeNull();
  });

  it('is missing until every output (CJS, ESM, declarations) exists', () => {
    write('src/index.ts', 1000);
    expect(script.distStatus(tmp)).toBe('missing');
    write('dist/index.cjs', 2000);
    write('dist/index.js', 2000);
    expect(script.distStatus(tmp)).toBe('missing'); // no declarations yet
    write('dist/types/index.d.ts', 2000);
    expect(script.distStatus(tmp)).toBe('fresh');
  });

  it('is stale when any source, build script or manifest is newer than the oldest output', () => {
    for (const out of script.OUTPUTS) write(out, 2000);
    write('src/arrangement/apply.ts', 1000);
    expect(script.distStatus(tmp)).toBe('fresh');
    write('src/arrangement/apply.ts', 3000);
    expect(script.distStatus(tmp)).toBe('stale');
    write('src/arrangement/apply.ts', 1000);
    write('scripts/build.mjs', 3000);
    expect(script.distStatus(tmp)).toBe('stale');
    write('scripts/build.mjs', 1000);
    write('package.json', 3000);
    expect(script.distStatus(tmp)).toBe('stale');
  });

  it('ignores node_modules when judging staleness', () => {
    for (const out of script.OUTPUTS) write(out, 2000);
    write('src/index.ts', 1000);
    write('node_modules/esbuild/index.js', 9000);
    expect(script.distStatus(tmp)).toBe('fresh');
  });

  it('runs before every sas-app build path, and the release deps build delegates to it', () => {
    const scripts = (JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    }).scripts;
    expect(scripts['build:contract']).toBe('node scripts/build-contract-dist.js');
    for (const hook of ['prebuild', 'pretest', 'pretypecheck', 'preelectron:dev']) {
      expect({ hook, script: scripts[hook] }).toEqual({ hook, script: expect.stringContaining('npm run build:contract') });
    }
    const deps = fs.readFileSync(path.join(APP_ROOT, 'scripts', 'build-file-deps.js'), 'utf8');
    expect(deps).toContain('build-contract-dist.js --force');
    const ci = fs.readFileSync(path.join(APP_ROOT, '..', 'scripts', 'build-workspace-deps.js'), 'utf8');
    expect(ci).toContain("'sas-arranger/packages/contract'");
  });
});

it('says that it will install and download before it does', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-says-'));
  try {
    const put = (file: string, text: string, mode?: number): void => {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text, { mode });
    };
    fs.mkdirSync(path.join(root, 'app/scripts'), { recursive: true });
    fs.copyFileSync(path.resolve(__dirname, '../build-contract-dist.js'), path.join(root, 'app/scripts/build-contract-dist.js'));
    put('app/package.json', JSON.stringify({ dependencies: { '@signalsandsorcery/arranger-contract': 'file:../arranger/packages/contract' } }));
    put('arranger/package.json', JSON.stringify({ workspaces: ['packages/*'] }));
    put('arranger/package-lock.json', '{}');
    put('arranger/packages/contract/package.json', '{}');
    // A stand-in for npm: it only says what it was asked for.
    put('bin/npm', '#!/bin/sh\necho "asked: $*"\n', 0o755);
    put('bin/npm.cmd', '@echo asked: %*\r\n');
    const env = { ...process.env };
    const name = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
    env[name] = `${path.join(root, 'bin')}${path.delimiter}${env[name] ?? ''}`;
    const said = spawnSync(process.execPath, [path.join(root, 'app/scripts/build-contract-dist.js')], { env, encoding: 'utf8' }).stdout;
    const warned = said.indexOf('arranger is not built: installing its packages from the lock file. This downloads them.');
    expect(warned).toBeGreaterThan(-1);
    expect(said.indexOf('asked: ci')).toBeGreaterThan(warned);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
