/**
 * `scripts/build-local-test.sh` (`npm run dist:local-test`) packages an unsigned local DMG on the engine core: it
 * refuses before cleaning or building anything when the core is not staged, when the Rust release contract refuses
 * the stage, or when asked for the retired C++ engine. Run in a scratch dir (the script works relative to its cwd) with
 * fake npm / npx / electron-builder / cmake that record any call, so nothing here ever builds or packages.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { notOnWindows } from '../../src/test/helpers/not-on-windows';

const script = path.join(__dirname, '..', 'build-local-test.sh');
const archDir = os.arch() === 'arm64' ? 'arm64' : 'x86_64';

let tmp: string;
let calls: string;
let sentinel: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'build-local-test-'));
  calls = path.join(tmp, 'calls.log');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  for (const tool of ['npm', 'npx', 'cmake', 'electron-builder']) {
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${calls}"\nexit 1\n`, { mode: 0o755 });
  }
  // a previous build's output: the script's clean step would delete it, so it surviving proves the refusal came first
  sentinel = path.join(tmp, 'dist', `mac-${archDir}`, 'keep');
  fs.mkdirSync(path.dirname(sentinel), { recursive: true });
  fs.writeFileSync(sentinel, 'previous build');
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A fake release contract in the scratch app dir: it passes or refuses as told, and records that it ran. */
function contract(passes: boolean): void {
  fs.mkdirSync(path.join(tmp, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'scripts', 'rust-release-contract.js'),
    `require('fs').appendFileSync(${JSON.stringify(calls)}, 'contract\\n');\n` +
      (passes ? '' : "console.error('fake contract: refused'); process.exitCode = 1;\n")
  );
}

function stageCore(): void {
  const dir = path.join(tmp, 'resources', 'sas-core', archDir);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['sas-core', 'sas-host-child']) fs.writeFileSync(path.join(dir, name), name, { mode: 0o755 });
}

function run(args: string[]): { status: number | null; out: string; calls: string[] } {
  const r = spawnSync('bash', [script, ...args], {
    cwd: tmp,
    encoding: 'utf-8',
    timeout: 30_000,
    env: { ...process.env, PATH: `${path.join(tmp, 'bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin` },
  });
  const log = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf-8').split('\n').filter(Boolean) : [];
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls: log };
}

const itUnix = notOnWindows('the script builds a disk image for macOS');

describe('build-local-test.sh: the local test DMG ships the engine core', () => {
  itUnix('--help names the core and no C++ engine option', () => {
    const r = run(['--help']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('resources/sas-core');
    expect(r.out).not.toMatch(/--build-engine|C\+\+ audio engine/);
    expect(r.calls).toEqual([]);
  });

  itUnix('--build-engine is refused before anything runs, and names how the core is staged', () => {
    contract(true);
    stageCore();
    const r = run(['--build-engine']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('build:native:core');
    expect(r.calls).toEqual([]);
    expect(fs.existsSync(sentinel)).toBe(true);
  });

  itUnix('no staged core: refused before the contract, the clean step and any build, even with --skip-binary-check', () => {
    contract(true);
    for (const args of [[], ['--skip-binary-check']]) {
      const r = run(args);
      expect(r.status).toBe(1);
      expect(r.out).toContain(`resources/sas-core/${archDir}/sas-core`);
      expect(r.calls).toEqual([]);
      expect(fs.existsSync(sentinel)).toBe(true);
    }
  });

  itUnix('a staged core without the plugin-host child is refused the same way', () => {
    contract(true);
    stageCore();
    fs.rmSync(path.join(tmp, 'resources', 'sas-core', archDir, 'sas-host-child'));
    const r = run(['--skip-binary-check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`resources/sas-core/${archDir}/sas-host-child`);
    expect(r.calls).toEqual([]);
    expect(fs.existsSync(sentinel)).toBe(true);
  });

  itUnix('a staged core the Rust release contract refuses: refused before the clean step and any build', () => {
    contract(false);
    stageCore();
    const r = run(['--skip-binary-check']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('fake contract: refused');
    expect(r.calls).toEqual(['contract']);
    expect(fs.existsSync(sentinel)).toBe(true);
  });

  itUnix('a staged core the contract accepts goes on to the clean step and the app build (the fake npm stops it there)', () => {
    contract(true);
    stageCore();
    const r = run(['--skip-binary-check']);
    expect(r.status).not.toBe(0); // the fake `npm run build` fails, under set -e
    expect(r.calls).toEqual(['contract', 'npm run build']);
    expect(fs.existsSync(sentinel)).toBe(false);
  });
});
