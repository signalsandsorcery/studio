/**
 * T4 (D-830, D-868): the shipped sas-audio-tool is the Rust build of ../sas-native-tools, staged by
 * scripts/build-native-tool.js. Nothing here runs the real cargo: a fake `cargo` on PATH writes a fake tool (a shell
 * script that answers `ping`), so the plan, the stage and its guards are exercised without a build.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { notOnWindows } from '../../src/test/helpers/not-on-windows';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const tool = require('../build-native-tool') as {
  archDir: (platform: string, arch: string) => string;
  planToolBuild: (
    env: NodeJS.ProcessEnv,
    host: { platform: string; arch: string; projectDir: string }
  ) => { workspace: string; cargoArgs: string[]; builtBinary: string; archDir: string; dest: string };
  assertPings: (binary: string) => { version: string };
  stageTool: (plan: { builtBinary: string; dest: string }) => { version: string };
  main: (args: string[], env?: NodeJS.ProcessEnv, host?: { platform: string; arch: string; projectDir: string }) => number;
};

const appDir = path.join(__dirname, '..', '..');
const itUnix = notOnWindows('the stand-ins for cargo and the tool are shell scripts');

const PING_OK = '{"type":"ping","success":true,"status":"ok","version":"0.1.0"}';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'build-native-tool-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function fakeTool(file: string, reply: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n[ "$1" = ping ] && echo '${reply}'\n`, { mode: 0o755 });
}

describe('build-native-tool: plan', () => {
  it('builds the sas-native-audio-tool bin from ../sas-native-tools and stages it at the path the app spawns', () => {
    const projectDir = path.join(tmp, 'sas-app');
    const mac = tool.planToolBuild({}, { platform: 'darwin', arch: 'arm64', projectDir });
    expect(mac.workspace).toBe(path.join(tmp, 'sas-native-tools'));
    expect(mac.cargoArgs).toEqual(['build', '--release', '--locked', '-p', 'sas-native-audio-tool', '--bin', 'sas-audio-tool']);
    expect(mac.builtBinary).toBe(path.join(tmp, 'sas-native-tools', 'target', 'release', 'sas-audio-tool'));
    expect(mac.dest).toBe(path.join(projectDir, 'resources', 'audio-tool', 'arm64', 'sas-audio-tool'));

    const linux = tool.planToolBuild({ CARGO_TARGET_DIR: path.join(tmp, 't') }, { platform: 'linux', arch: 'x64', projectDir });
    expect(linux.builtBinary).toBe(path.join(tmp, 't', 'release', 'sas-audio-tool'));
    // linux-payload.json installs audio-tool/x86_64/sas-audio-tool
    expect(linux.dest).toBe(path.join(projectDir, 'resources', 'audio-tool', 'x86_64', 'sas-audio-tool'));

    expect(mac.remap).toEqual([]);
    expect(linux.remap).toEqual([]);
    const win = tool.planToolBuild({}, { platform: 'win32', arch: 'x64', projectDir, home: path.join(tmp, 'home') });
    expect(win.builtBinary.endsWith(path.join('release', 'sas-audio-tool.exe'))).toBe(true);
    // Windows remaps every build-machine path (no home in the shipped binary)
    expect(win.remap).toEqual([
      `--remap-path-prefix=${path.join(tmp, 'home')}=~`,
      `--remap-path-prefix=${path.join(tmp, 'home', '.cargo')}=/cargo`,
      `--remap-path-prefix=${path.join(tmp, 'sas-native-tools')}=/build`,
      `--remap-path-prefix=${path.join(tmp, 'sas-native-tools', 'target')}=/target`,
    ]);
    expect(win.dest).toBe(path.join(projectDir, 'resources', 'audio-tool', 'win32-x64', 'sas-audio-tool.exe'));
  });

  it('refuses a platform/arch the app has no stage for', () => {
    expect(() => tool.archDir('win32', 'arm64')).toThrow(/win32-x64/);
    expect(() => tool.archDir('linux', 'ia32')).toThrow(/no stage/);
  });
});

describe('build-native-tool: stage', () => {
  it('refuses when cargo left no binary', () => {
    const plan = { builtBinary: path.join(tmp, 'missing'), dest: path.join(tmp, 'res', 'sas-audio-tool') };
    expect(() => tool.stageTool(plan)).toThrow(/binary not found after the cargo build/);
    expect(fs.existsSync(plan.dest)).toBe(false);
  });

  itUnix('stages a fresh inode and returns the ping reply', () => {
    const built = path.join(tmp, 'target', 'release', 'sas-audio-tool');
    fakeTool(built, PING_OK);
    const dest = path.join(tmp, 'res', 'arm64', 'sas-audio-tool');
    fakeTool(dest, PING_OK); // an earlier stage
    const before = fs.statSync(dest).ino;
    expect(tool.stageTool({ builtBinary: built, dest }).version).toBe('0.1.0');
    expect(fs.statSync(dest).ino).not.toBe(before);
    expect(fs.statSync(dest).mode & 0o111).not.toBe(0);
    expect(fs.readdirSync(path.dirname(dest))).toEqual(['sas-audio-tool']);
  });

  itUnix('removes the stage when the binary does not answer ping like the tool', () => {
    for (const reply of ['{"type":"ping","success":false,"status":"ok","version":"1"}', 'hello', '{"type":"ping","success":true,"status":"ok","version":""}']) {
      const built = path.join(tmp, 'b', 'sas-audio-tool');
      fakeTool(built, reply);
      const dest = path.join(tmp, 'res2', 'sas-audio-tool');
      expect(() => tool.stageTool({ builtBinary: built, dest })).toThrow(/ping/);
      expect(fs.existsSync(dest)).toBe(false);
    }
  });
});

describe('build-native-tool: main', () => {
  function tree(): { projectDir: string; bin: string; env: NodeJS.ProcessEnv } {
    const projectDir = path.join(tmp, 'sas-app');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'sas-native-tools'));
    fs.writeFileSync(path.join(tmp, 'sas-native-tools', 'Cargo.toml'), '[workspace]\n');
    const bin = path.join(tmp, 'bin');
    fs.mkdirSync(bin);
    const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, CARGO_TARGET_DIR: path.join(tmp, 'target') };
    return { projectDir, bin, env };
  }

  itUnix('runs cargo in the workspace and stages its binary', () => {
    const { projectDir, bin, env } = tree();
    const log = path.join(tmp, 'cargo.log');
    const prebuilt = path.join(tmp, 'prebuilt-tool');
    fakeTool(prebuilt, PING_OK);
    fs.writeFileSync(
      path.join(bin, 'cargo'),
      `#!/bin/sh\necho "$PWD $*" > "${log}"\nmkdir -p "$CARGO_TARGET_DIR/release"\ncp "${prebuilt}" "$CARGO_TARGET_DIR/release/sas-audio-tool"\n`,
      { mode: 0o755 }
    );
    expect(tool.main([], env, { platform: 'darwin', arch: 'arm64', projectDir })).toBe(0);
    expect(fs.readFileSync(log, 'utf8').trim()).toBe(
      `${fs.realpathSync(path.join(tmp, 'sas-native-tools'))} build --release --locked -p sas-native-audio-tool --bin sas-audio-tool`
    );
    expect(fs.existsSync(path.join(projectDir, 'resources', 'audio-tool', 'arm64', 'sas-audio-tool'))).toBe(true);
  });

  itUnix('a failed cargo build stages nothing', () => {
    const { projectDir, bin, env } = tree();
    fs.writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\nexit 101\n', { mode: 0o755 });
    expect(() => tool.main([], env, { platform: 'darwin', arch: 'arm64', projectDir })).toThrow(/cargo build failed \(exit 101\)/);
    expect(fs.existsSync(path.join(projectDir, 'resources'))).toBe(false);
  });

  it('refuses without the Rust workspace, and refuses unknown options', () => {
    const projectDir = path.join(tmp, 'sas-app');
    expect(() => tool.main([], {}, { platform: 'darwin', arch: 'arm64', projectDir })).toThrow(/Rust workspace is missing/);
    expect(() => tool.main(['--cmake'], {}, { platform: 'darwin', arch: 'arm64', projectDir })).toThrow(/unknown option/);
  });

  itUnix('--dry-run (the real tree) builds nothing and names the Rust workspace', () => {
    const r = spawnSync(process.execPath, [path.join(appDir, 'scripts', 'build-native-tool.js'), '--dry-run'], {
      cwd: appDir,
      encoding: 'utf-8',
      env: { ...process.env, PATH: '/usr/bin:/bin' },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Rust audio tool .*sas-native-tools.*resources\/audio-tool\/(arm64|x86_64)\/sas-audio-tool/);
  });
});
