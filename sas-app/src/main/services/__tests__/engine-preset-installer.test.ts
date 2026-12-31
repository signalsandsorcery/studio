/** @jest-environment node */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Configuration } from 'app-builder-lib';
import { getFileMatchers } from 'app-builder-lib/out/fileMatcher';
import { checkExtraResources } from '../../../../scripts/verify-resources';
import { registerSetupSystemHandlers } from '../../handlers/setup-system';
import { EnginePresetInstallerService } from '../engine-preset-installer';

const mockStoreData = new Map<string, unknown>();
const mockStoreSet = jest.fn((key: string, value: unknown): void => {
  mockStoreData.set(key, value);
});
const mockHandlers = new Map<string, () => Promise<unknown>>();
const mockStatusChanged = jest.fn();
const mockAnalytics = jest.fn();
const mockInstallAudio = jest.fn<Promise<void>, []>();
const mockInstallStemModel = jest.fn();
let mockHome: string;
let mockAppPath: string;
let mockPackaged: boolean;
/** The sounds of the built-in synth ship with the app; without them setup looks for the older catalog, which most of these tests are about. */
let mockBuiltIn = false;

jest.mock('electron', () => ({
  app: {
    getAppPath: () => mockAppPath,
    get isPackaged(): boolean { return mockPackaged; },
  },
  ipcMain: {
    handle: (channel: string, handler: () => Promise<unknown>) => mockHandlers.set(channel, handler),
  },
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: mockStatusChanged },
    }],
  },
}));
jest.mock('electron-store', () => jest.fn(() => ({
  get: (key: string) => mockStoreData.get(key),
  set: (key: string, value: unknown) => mockStoreSet(key, value),
})));
jest.mock('os', () => ({
  ...jest.requireActual<typeof import('os')>('os'),
  homedir: () => mockHome,
}));
jest.mock('../../../music-engine/services/simulacrum-preset-service', () => ({
  isSimulacrumDesktopLibraryInstalled: () => mockBuiltIn,
  resolveDefaultSimulacrumLibraryPath: () => '/app/presets/Simulacrum',
}));
jest.mock('../../surge-manager', () => ({ surgeManager: {} }));
jest.mock('../analytics', () => ({
  trackSurgeCheck: jest.fn(),
  trackPresetsInstall: (...args: unknown[]) => mockAnalytics(...args),
}));
jest.mock('../audio-tool-installer', () => ({
  AudioToolInstallerService: { install: () => mockInstallAudio() },
}));

jest.mock('../stem-splitter-installer', () => ({
  StemSplitterInstallerService: { installModel: () => mockInstallStemModel() },
}));

const STORE_KEY = 'enginePresetInstallation';
const MANIFEST = { plugin: 'Surge XT', version: '1.0', presets: [{ name: 'Generated bass', category: 'FX-Hi' }] };
const STATE = Buffer.from('generated state').toString('base64');
const BUNDLED_VERSION = '1.3.2-dev';
const OLD_VERSION = '1.2.0';

function writeCatalog(directory: string, version: string): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(MANIFEST));
  fs.writeFileSync(path.join(directory, 'FX-Hi.json'), JSON.stringify({ 'Generated bass': STATE }));
  fs.writeFileSync(path.join(directory, 'PRESET_VERSION'), version);
}

function snapshot(directory: string): Array<[string, Buffer, number]> {
  return fs.readdirSync(directory).sort().map(name => {
    const file = path.join(directory, name);
    return [name, fs.readFileSync(file), fs.statSync(file).mtimeMs];
  });
}

async function callSetup(channel: string): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`Missing setup handler: ${channel}`);
  return handler();
}

describe.each([
  { layout: 'development', packaged: false },
  { layout: 'packaged', packaged: true },
])('bundled presets in $layout', ({ packaged }) => {
  let root: string;
  let bundle: string;
  let install: string;
  let previousAppData: string | undefined;
  let originalResources: PropertyDescriptor | undefined;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bundled-preset-install-'));
    mockHome = path.join(root, 'home');
    const appData = path.join(mockHome, 'AppData', 'Roaming');
    previousAppData = process.env.APPDATA;
    process.env.APPDATA = appData;
    const userDataRoot = process.platform === 'darwin'
      ? path.join(mockHome, 'Library', 'Application Support')
      : process.platform === 'win32' ? appData : path.join(mockHome, '.config');
    install = path.join(userDataRoot, 'signals-and-sorcery', 'presets', 'SurgeXT');

    mockPackaged = packaged;
    const project = path.join(root, 'project');
    mockAppPath = path.join(project, 'dist', 'main');
    const developerResources = path.join(project, 'resources');
    const packagedResources = path.join(root, 'package-resources');
    originalResources = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
    Object.defineProperty(process, 'resourcesPath', { value: packagedResources, configurable: true });
    bundle = path.join(packaged ? packagedResources : developerResources, 'synth-presets');
    const inactiveBundle = path.join(packaged ? developerResources : packagedResources, 'synth-presets');
    writeCatalog(path.join(inactiveBundle, 'SurgeXT'), '9.9.8');
    fs.writeFileSync(path.join(inactiveBundle, 'PRESET_VERSION'), '9.9.9');

    jest.clearAllMocks();
    mockStoreData.clear();
    mockBuiltIn = false;
    mockHandlers.clear();
    mockInstallAudio.mockReset().mockResolvedValue(undefined);
    registerSetupSystemHandlers();
  });

  afterEach(() => {
    if (originalResources) {
      Object.defineProperty(process, 'resourcesPath', originalResources);
    } else {
      Reflect.deleteProperty(process, 'resourcesPath');
    }
    if (previousAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = previousAppData;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeBundle(): string {
    const source = path.join(bundle, 'SurgeXT');
    writeCatalog(source, '1.5.8');
    fs.writeFileSync(path.join(bundle, 'PRESET_VERSION'), ` ${BUNDLED_VERSION}\n`);
    return source;
  }

  function seedInstalled(version = OLD_VERSION): void {
    writeCatalog(install, version);
    mockStoreData.set(STORE_KEY, { presetVersion: version, installPath: install, lastInstallDate: '2026-01-01' });
  }

  it.each([null, '', ' \n\t ', 'invalid'])('refuses unusable bundled marker %j when no presets exist', async (marker) => {
    if (marker !== null) {
      writeBundle();
      fs.writeFileSync(path.join(bundle, 'PRESET_VERSION'), marker);
    }
    await expect(callSetup('setup:install-bundled-deps')).resolves.toMatchObject({
      success: false,
      results: {
        presets: { success: false, error: expect.stringContaining(path.join(bundle, 'PRESET_VERSION')) },
        audioTool: { success: true, error: '' },
      },
    });
    await expect(callSetup('setup:check-presets')).resolves.toMatchObject({ installed: false, version: null, path: install });
    expect(fs.existsSync(install)).toBe(false);
    expect(mockStoreSet).not.toHaveBeenCalled();
    expect(mockAnalytics).toHaveBeenCalledWith(false, expect.any(String));
    expect(mockStatusChanged).toHaveBeenCalledTimes(1);
    expect(mockStatusChanged).toHaveBeenCalledWith('setup:presets-status-changed');
  });

  it.each(['manifest.json', 'FX-Hi.json'])('refuses a missing bundled %s', async (file) => {
    const source = writeBundle();
    fs.unlinkSync(path.join(source, file));
    await expect(EnginePresetInstallerService.installPresets()).rejects.toThrow(/preset|manifest/i);
    expect(fs.existsSync(install)).toBe(false);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });

  it('reports the built-in synth\'s own sounds first', async () => {
    seedInstalled();
    mockBuiltIn = true;
    await expect(callSetup('setup:check-presets')).resolves.toEqual({ installed: true, version: 'simulacrum-v1', path: '/app/presets/Simulacrum' });
  });

  it('does not report a marker and stale store metadata as availability', async () => {
    seedInstalled();
    fs.unlinkSync(path.join(install, 'manifest.json'));
    await expect(callSetup('setup:check-presets')).resolves.toEqual({
      installed: false, version: null, path: install, lastInstallDate: null,
    });
  });

  it.each(['absent marker', 'invalid manifest', 'invalid staged category'])('retains the usable set with %s', async (defect) => {
    seedInstalled();
    const before = snapshot(install);
    if (defect !== 'absent marker') {
      const source = writeBundle();
      const file = defect === 'invalid manifest' ? 'manifest.json' : 'FX-Hi.json';
      fs.writeFileSync(path.join(source, file), '{}');
    }
    await expect(EnginePresetInstallerService.installPresets()).resolves.toMatchObject({
      status: 'retained', version: OLD_VERSION, reason: expect.any(String),
    });
    await expect(callSetup('setup:install-bundled-deps')).resolves.toMatchObject({
      success: true, results: { presets: { success: true, error: '' } },
    });
    expect(snapshot(install)).toEqual(before);
    expect(fs.readdirSync(path.dirname(install))).toEqual(['SurgeXT']);
    expect(mockStoreSet).not.toHaveBeenCalled();
    expect(mockStatusChanged).toHaveBeenCalledTimes(1);
  });

  if (packaged) {
    it('stages only the canonical Windows preset root and reuses a matching installed catalog', async () => {
      const project = path.join(root, 'staged-project');
      const manifest = fs.readFileSync(path.resolve(__dirname, '../../../../package.json'));
      const { build } = JSON.parse(manifest.toString()) as { build: Configuration };
      const canonical = 'resources/synth-presets/';
      const legacy = 'resources/synthetic-presets/';
      const legacyMarker = path.join(project, legacy, 'PRESET_VERSION');
      fs.mkdirSync(path.dirname(legacyMarker), { recursive: true });
      fs.writeFileSync(legacyMarker, 'generated legacy sentinel');
      fs.writeFileSync(path.join(project, 'package.json'), manifest);

      const presetChecks = () => checkExtraResources('win32', project)
        .filter(({ message }) => message.includes(canonical) || message.includes(legacy));
      expect(presetChecks()).toEqual([
        { status: 'FAIL', message: 'extraResources "resources/synth-presets/" → MISSING' },
      ]);

      const newBundle = path.join(project, canonical);
      writeCatalog(path.join(newBundle, 'SurgeXT'), '1.5.8');
      fs.writeFileSync(path.join(newBundle, 'PRESET_VERSION'), BUNDLED_VERSION);
      expect(presetChecks()).toEqual([
        { status: 'PASS', message: 'extraResources "resources/synth-presets/" → exists' },
      ]);

      const dest = path.dirname(bundle);
      const matchers = getFileMatchers(build, 'extraResources', dest, {
        defaultSrc: project,
        customBuildOptions: build.win ?? {},
        globalOutDir: path.join(project, 'dist'),
        macroExpander: value => value.replace(/\$\{arch\}/g, 'x64'),
      }) ?? [];
      const outputs = (input: string): string[] => matchers.flatMap(matcher => {
        const relative = path.relative(matcher.from, input);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return [];
        if (!matcher.createFilter()(input, fs.lstatSync(input))) return [];
        return [path.join(matcher.to, relative)];
      });

      expect(outputs(legacyMarker)).toEqual([]);
      for (const file of ['PRESET_VERSION', 'SurgeXT/PRESET_VERSION', 'SurgeXT/manifest.json', 'SurgeXT/FX-Hi.json']) {
        const input = path.join(newBundle, file);
        const output = path.join(bundle, file);
        expect(outputs(input)).toEqual([output]);
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.copyFileSync(input, output);
      }

      seedInstalled(BUNDLED_VERSION);
      const before = snapshot(install);
      const copy = jest.spyOn(jest.requireActual<typeof fs>('fs'), 'copyFileSync');
      try {
        await expect(EnginePresetInstallerService.installPresets()).resolves.toEqual({
          status: 'already-installed', version: BUNDLED_VERSION,
        });
        expect(copy).not.toHaveBeenCalled();
        expect(snapshot(install)).toEqual(before);
        expect(mockStoreSet).not.toHaveBeenCalled();
      } finally {
        copy.mockRestore();
      }
    });
  }

  it('reuses a matching usable catalog without copying or saving metadata', async () => {
    writeBundle();
    seedInstalled(BUNDLED_VERSION);
    const before = snapshot(install);
    await expect(EnginePresetInstallerService.installPresets()).resolves.toEqual({
      status: 'already-installed', version: BUNDLED_VERSION,
    });
    expect(snapshot(install)).toEqual(before);
    expect(mockStoreSet).not.toHaveBeenCalled();
    expect(EnginePresetInstallerService.getInstallationStatus().lastInstallDate).toBe('2026-01-01');
  });

  it('repairs a malformed installed category despite matching version markers', async () => {
    const source = writeBundle();
    seedInstalled(BUNDLED_VERSION);
    fs.writeFileSync(path.join(install, 'FX-Hi.json'), '{}');

    await expect(EnginePresetInstallerService.installPresets()).resolves.toEqual({
      status: 'installed', version: BUNDLED_VERSION,
    });
    expect(fs.readFileSync(path.join(install, 'FX-Hi.json'))).toEqual(fs.readFileSync(path.join(source, 'FX-Hi.json')));
    expect(mockStoreSet).toHaveBeenCalledTimes(1);
  });

  it('reports failure and preserves malformed matching files when the bundle cannot repair them', async () => {
    const source = writeBundle();
    seedInstalled(BUNDLED_VERSION);
    fs.writeFileSync(path.join(install, 'FX-Hi.json'), '{}');
    fs.writeFileSync(path.join(source, 'FX-Hi.json'), '{}');
    const before = snapshot(install);

    await expect(callSetup('setup:install-bundled-deps')).resolves.toMatchObject({
      success: false,
      results: {
        presets: { success: false, error: expect.stringContaining(source) },
        audioTool: { success: true, error: '' },
      },
    });
    expect(snapshot(install)).toEqual(before);
    expect(fs.readdirSync(path.dirname(install))).toEqual(['SurgeXT']);
    expect(mockStoreSet).not.toHaveBeenCalled();
  });

  it('publishes a verified new catalog and reports the outer marker through setup', async () => {
    const source = writeBundle();
    fs.writeFileSync(path.join(source, '.DS_Store'), 'ignored');
    await expect(callSetup('setup:install-bundled-deps')).resolves.toEqual({
      success: true,
      results: {
        luasocket: { success: true, error: '' },
        bridge: { success: true, error: '' },
        presets: { success: true, error: '' },
        audioTool: { success: true, error: '' },
      },
    });
    await expect(callSetup('setup:check-presets')).resolves.toMatchObject({
      installed: true, version: BUNDLED_VERSION, path: install,
    });
    expect(fs.readFileSync(path.join(install, 'PRESET_VERSION'), 'utf8').trim()).toBe(BUNDLED_VERSION);
    expect(fs.readFileSync(path.join(install, 'manifest.json'))).toEqual(fs.readFileSync(path.join(source, 'manifest.json')));
    expect(fs.readFileSync(path.join(install, 'FX-Hi.json'))).toEqual(fs.readFileSync(path.join(source, 'FX-Hi.json')));
    expect(fs.existsSync(path.join(install, '.DS_Store'))).toBe(false);
    expect(mockStoreSet).toHaveBeenCalledTimes(1);
    expect(mockStoreSet).toHaveBeenCalledWith(STORE_KEY, expect.objectContaining({ presetVersion: BUNDLED_VERSION, installPath: install }));
    expect(mockAnalytics).toHaveBeenCalledWith(true);
  });

  it('restores the original usable catalog after promotion fails and can retry', async () => {
    writeBundle();
    seedInstalled();
    fs.writeFileSync(path.join(install, 'previous-only.txt'), 'retained asset');
    const before = snapshot(install);
    const fileSystem = jest.requireActual<typeof fs>('fs');
    const rename = fileSystem.renameSync;
    const inject = jest.spyOn(fileSystem, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(from)) === 'prepared' && String(to) === install) {
        throw new Error('generated promotion failure');
      }
      return rename(from, to);
    });
    try {
      await expect(EnginePresetInstallerService.installPresets()).resolves.toEqual({
        status: 'retained', version: OLD_VERSION, reason: 'generated promotion failure',
      });
      expect(snapshot(install)).toEqual(before);
      expect(fs.readdirSync(path.dirname(install))).toEqual(['SurgeXT']);
      expect(mockStoreSet).not.toHaveBeenCalled();
    } finally {
      inject.mockRestore();
    }
    await expect(EnginePresetInstallerService.installPresets()).resolves.toEqual({
      status: 'installed', version: BUNDLED_VERSION,
    });
    expect(fs.existsSync(path.join(install, 'previous-only.txt'))).toBe(false);
    expect(mockStoreSet).toHaveBeenCalledTimes(1);
  });

  it('leaves the previous files recoverable if the filesystem refuses promotion and rollback', async () => {
    writeBundle();
    seedInstalled();
    const before = snapshot(install);
    const fileSystem = jest.requireActual<typeof fs>('fs');
    const rename = fileSystem.renameSync;
    const inject = jest.spyOn(fileSystem, 'renameSync').mockImplementation((from, to) => {
      if (String(to) === install) throw new Error('generated rename refusal');
      return rename(from, to);
    });
    try {
      await expect(EnginePresetInstallerService.installPresets()).rejects.toThrow('They are preserved at:');
      expect(fs.existsSync(install)).toBe(false);
      const parent = path.dirname(install);
      const [staging] = fs.readdirSync(parent);
      expect(staging).toMatch(/^\.surge-presets-/);
      expect(snapshot(path.join(parent, staging, 'previous'))).toEqual(before);
      expect(mockStoreSet).not.toHaveBeenCalled();
    } finally {
      inject.mockRestore();
    }
  });

  it('keeps a cold full-size catalog usable after an optional model failure and setup restart', async () => {
    const source = writeBundle();
    const categories = ['Bass-Low', 'Synth-Hi'];
    const entries = Array.from({ length: 525 }, (_, index) => ({
      name: `Generated preset ${index}`,
      category: categories[index % categories.length],
      state: Buffer.from(`synthetic state ${index}`).toString('base64'),
    }));
    fs.writeFileSync(path.join(source, 'manifest.json'), JSON.stringify({
      ...MANIFEST,
      presets: entries.map(({ name, category }) => ({ name, category })),
    }));
    for (const category of categories) {
      const states = entries.filter(entry => entry.category === category)
        .map(({ name, state }) => [name, state]);
      fs.writeFileSync(path.join(source, `${category}.json`), JSON.stringify(Object.fromEntries(states)));
    }

    expect(fs.existsSync(install)).toBe(false);
    await expect(callSetup('setup:install-bundled-deps')).resolves.toMatchObject({
      success: true,
      results: { presets: { success: true } },
    });
    const failure = { state: 'failed', error: 'Synthetic unavailable model source' };
    mockInstallStemModel.mockResolvedValueOnce(failure);
    await expect(callSetup('setup:install-stem-model')).resolves.toEqual(failure);

    mockHandlers.clear();
    registerSetupSystemHandlers();
    await expect(callSetup('setup:check-presets')).resolves.toMatchObject({
      installed: true, version: BUNDLED_VERSION, path: install,
    });

    const { EnginePresetService } = await import('../../../music-engine/services/engine-preset-service');
    const restarted = new EnginePresetService(install);
    await expect(restarted.getCategories()).resolves.toEqual(categories);
    for (const category of categories) {
      const names = entries.filter(entry => entry.category === category).map(entry => entry.name);
      await expect(restarted.getPresetsForCategory(category)).resolves.toEqual(names);
    }
    for (const entry of entries) {
      await expect(restarted.getPreset(entry.category, entry.name)).resolves.toEqual(entry);
    }
    expect(mockInstallStemModel).toHaveBeenCalledTimes(1);
    expect(mockStoreSet).toHaveBeenCalledTimes(1);
  });

  it('keeps audio-tool failure independent of verified preset success', async () => {
    writeBundle();
    mockInstallAudio.mockRejectedValueOnce(new Error('generated audio-tool failure'));
    await expect(callSetup('setup:install-bundled-deps')).resolves.toMatchObject({
      success: false,
      results: { presets: { success: true, error: '' }, audioTool: { success: false, error: 'generated audio-tool failure' } },
    });
    expect(EnginePresetInstallerService.getInstallationStatus()).toMatchObject({ installed: true, version: BUNDLED_VERSION });
  });
});
