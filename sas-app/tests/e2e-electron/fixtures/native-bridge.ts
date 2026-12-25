import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { _electron, type ElectronApplication } from '@playwright/test';

function scratchPath(input: string | undefined): string {
  if (!input || !path.isAbsolute(input)) throw Error('An absolute scratch path is required');
  const resolved = fs.realpathSync(input);
  const base = process.platform === 'darwin' ? '/private/tmp' : process.platform === 'linux' ? '/tmp' : fs.realpathSync(tmpdir());
  if (!resolved.startsWith(base + path.sep)) throw Error('Use only a disposable profile and executable under ' + base);
  return resolved;
}

// Use a pre-staged disposable Electron. Never fall back to the developer's
// Electron.app, which can write preferences even when HOME is isolated.
function disposableExecutable(): string {
  const exe = scratchPath(process.env.STUDIO_BRIDGE_ELECTRON);
  if (process.platform === 'darwin') {
    if (!exe.endsWith('/Electron.app/Contents/MacOS/Electron')) {
      throw Error('Expected a disposable Electron.app under /private/tmp');
    }
    const contents = path.dirname(path.dirname(exe));
    const bundleId = (dir: string): string => execFileSync('/usr/bin/plutil', [
      '-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(dir, 'Info.plist'),
    ], { encoding: 'utf8' }).trim();
    const id = bundleId(contents);
    if (!/^com\.signalsandsorcery\.Regression[a-zA-Z0-9]+$/.test(id)) throw Error('Expected a private regression bundle ID');
    const fw = path.join(contents, 'Frameworks');
    const helpers = fs.readdirSync(fw).filter(name => name.endsWith('.app'));
    if (!helpers.length || helpers.some(name => !bundleId(path.join(fw, name, 'Contents')).startsWith(id + '.'))) {
      throw Error('Expected private regression helper IDs');
    }
  } else if (path.basename(exe) !== (process.platform === 'win32' ? 'electron.exe' : 'electron')) {
    throw Error('Expected a disposable Electron executable');
  }
  return exe;
}

async function stage(root: string, replies: Record<string, unknown>): Promise<void> {
  const { build } = await import('esbuild');
  const src = path.resolve(__dirname, '../../../src');
  const here = (name: string): string => path.join(root, name);
  for (const name of ['home', 'appData', 'userData', 'sessionData', 'temp', 'crashDumps', 'logs', 'cache']) {
    fs.mkdirSync(here(name), { mode: 0o700 });
  }
  fs.copyFileSync(path.join(__dirname, 'native-bridge-main.cjs'), here('main.cjs'));
  fs.writeFileSync(here('replies.json'), JSON.stringify(replies));
  fs.writeFileSync(here('index.html'), `<!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src file:; base-uri 'none'; form-action 'none'">
    <title>Native bridge regression</title><script src="shim.js"></script>`);
  const preload = await build({
    entryPoints: [path.join(src, 'preload/index.ts')], outfile: here('preload.cjs'),
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], metafile: true,
  });
  if (Object.keys(preload.metafile.inputs).length !== 1 ||
      Object.values(preload.metafile.outputs).some(out => out.imports.some(dep => dep.path !== 'electron'))) {
    throw Error('Review new preload dependencies before enabling this fixture');
  }
  await build({
    entryPoints: [path.join(src, 'renderer/services/browserElectronApiShim.ts')], outfile: here('shim.js'),
    bundle: true, platform: 'browser', format: 'iife', target: 'es2022',
    alias: { path: 'path-browserify' }, // as the page's own build has it
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"', 'process.env': '{}' },
    banner: { js: 'window.__beforeShim = window.electronAPI;' },
    footer: { js: 'window.__shimLoaded = true;' },
  });
}

export async function withNativeBridge(
  replies: Record<string, unknown>, exercise: (electron: ElectronApplication) => Promise<void>,
): Promise<void> {
  if (process.env.STUDIO_NATIVE_BRIDGE !== '1' || process.env.SAS_REQUIRE_ISOLATED_HOME !== '1') {
    throw Error('Isolated native bridge run required');
  }
  if (process.getuid?.() === 0) throw Error('Refusing to run Electron without its sandbox');
  const executablePath = disposableExecutable();
  const home = scratchPath(process.env.HOME);
  const root = fs.mkdtempSync(path.join(home, 'sas-native-bridge-'));
  const here = (name: string): string => path.join(root, name);
  try {
    await stage(root, replies);
    const env: Record<string, string> = {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'en_US.UTF-8',
      HOME: here('home'), CFFIXED_USER_HOME: here('home'),
      TMPDIR: here('temp'), TMP: here('temp'), TEMP: here('temp'),
      XDG_CONFIG_HOME: here('appData'), XDG_CACHE_HOME: here('cache'), XDG_DATA_HOME: here('userData'),
      STUDIO_NATIVE_BRIDGE: '1', SAS_REQUIRE_ISOLATED_HOME: '1', E2E_ISOLATED_DATA: 'true',
      SAS_TRIAL_NO_CPP_PLUGIN_SCAN: '1', SAS_TRIAL_NO_CORE_PLUGIN_SCAN: '1', SAS_ENGINE_DUMMY_DEVICE: '1',
      SAS_STORE_RECORDING: '0', ELECTRON_USER_DATA_PATH: here('userData'),
    };
    if (process.platform === 'linux' && process.env.DISPLAY) env.DISPLAY = process.env.DISPLAY;
    if (process.platform === 'win32') {
      env.USERPROFILE = env.HOME;
      env.APPDATA = here('appData');
      env.LOCALAPPDATA = here('userData');
      env.SystemRoot = process.env.SystemRoot || 'C:\\Windows';
      env.PATH = path.join(env.SystemRoot, 'System32');
    }
    const electron = await _electron.launch({
      executablePath, cwd: root, env, timeout: 25_000,
      args: [
        '--disable-background-networking', '--disable-component-update', '--disable-sync',
        '--no-first-run', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND',
        '--user-data-dir=' + here('userData'), '--disk-cache-dir=' + here('cache'), here('main.cjs'),
      ],
    });
    try {
      await exercise(electron);
    } finally {
      await electron.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
