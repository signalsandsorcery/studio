/**
 * PluginHostImpl drum-kit + audio-file listing (SDK 1.2.0 additions).
 *
 * Pins the wiring the drum-generator plugin relies on:
 *
 *   - setTrackDrumKit loads the engine's built-in `sampler` once per
 *     track (idempotent on the same track), configures it with the
 *     given sample via `sampler.setSingleSound`, and persists the
 *     "sas.drum-sampler" instrument + sample filename to the tracks
 *     DB row so the InstrumentDrawer surfaces it.
 *   - listAudioFiles walks the filesystem (non-recursive by default,
 *     recursive when asked), filters by extension, and degrades to
 *     `[]` on a missing directory rather than throwing.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

// ── Engine mock ─────────────────────────────────────────────────────────
interface MockEngine {
  getPluginList: MockFn;
  loadBuiltInPlugin: MockFn;
  setSamplerSingleSound: MockFn;
  transportGetBPM: MockFn;
  transportGetState: MockFn;
  getSceneList: MockFn;
  projectSave: MockFn;
}
const mockEngine: MockEngine = {
  getPluginList: jest.fn() as MockFn,
  loadBuiltInPlugin: jest.fn() as MockFn,
  setSamplerSingleSound: jest.fn() as MockFn,
  transportGetBPM: jest.fn() as MockFn,
  transportGetState: jest.fn() as MockFn,
  getSceneList: jest.fn() as MockFn,
  projectSave: jest.fn() as MockFn,
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve(mockEngine)),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => {}),
}));

// ── DB mock — used for the tracks-row UPDATE in setTrackDrumKit ────────
const mockDbRun = jest.fn() as MockFn;
const mockDbGet = jest.fn() as MockFn;
const mockDbAll = jest.fn().mockReturnValue([]) as MockFn;

// ── fs/promises mock — listAudioFiles uses readdir + Dirent ────────────
// Each test sets up an in-memory tree keyed by absolute path. The mock
// readdir returns the entries for the requested dir or throws ENOENT.
type TreeEntry = { name: string; isDir: boolean };
const fsTree = new Map<string, TreeEntry[]>();
function makeDirent(name: string, isDir: boolean): import('fs').Dirent {
  return {
    name,
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  // The Dirent shape evolved across Node versions; cast keeps the test
  // resilient to optional properties the real impl may add later.
  } as unknown as import('fs').Dirent;
}
jest.mock('fs/promises', () => ({
  realpath: async () => { throw new Error('ENOENT'); }, // the tree is not on disk
  readdir: jest.fn().mockImplementation(async (...args: unknown[]) => {
    // Production walks with path.join(), which produces '\'-separated child
    // paths on Windows; the tree is keyed by posix strings, so normalize the
    // lookup (no-op on macOS/Linux).
    const dir = String(args[0]).replace(/\\/g, '/');
    const entries = fsTree.get(dir);
    if (!entries) {
      const err = new Error(`ENOENT: ${dir}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return entries.map(e => makeDirent(e.name, e.isDir));
  }),
}));

// ── Misc dependencies — keep stubs minimal ─────────────────────────────
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../../../shared/paths', () => ({
  // Keep the real exports — listAudioFiles returns its paths through the real
  // toPosixPath ('/'-separated on every OS is the production contract).
  // Only the user-data root is stubbed.
  ...jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths'),
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    isAvailableByName: jest.fn<(name: string) => Promise<boolean>>().mockResolvedValue(true),
    getAvailableInstruments: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
    isInstrumentAvailable: jest.fn<() => Promise<boolean>>().mockResolvedValue(false),
    getInstrumentByPluginId: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    getInstrumentByName: jest.fn<() => Promise<undefined>>().mockResolvedValue(undefined),
    refresh: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
  },
}));
jest.mock('../plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import type { PluginDataService } from '../plugin-data-service';
import { PluginError } from '../../../shared/types/plugin-sdk.types';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

function makeOwnedHost(pluginId = 'drum-test'): PluginHostImpl {
  const host = new PluginHostImpl(pluginId, { projectId: 'proj-1' });
  host._setActiveSceneId('scene-X');
  (host as unknown as { ownedTrackIds: Set<string> }).ownedTrackIds.add('engine-track-1');
  return host;
}

describe('PluginHostImpl.setTrackDrumKit', () => {
  beforeEach(() => {
    mockEngine.getPluginList.mockReset();
    mockEngine.loadBuiltInPlugin.mockReset();
    mockEngine.setSamplerSingleSound.mockReset();
    mockEngine.projectSave.mockReset().mockResolvedValue({ ok: true });
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.transportGetState.mockResolvedValue({ ok: true, data: {} });
    mockEngine.getSceneList.mockResolvedValue({ ok: true, data: [] });
    mockDbRun.mockReset();
    mockDbGet.mockReset();
    mockDbAll.mockReset().mockReturnValue([]);
  });

  it('loads the built-in sampler when none is present, then sets the sound', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [
        { index: 0, name: 'Volume & Pan Plugin', type: 'internal', pluginId: '', enabled: true, hasState: false },
      ],
    });
    mockEngine.loadBuiltInPlugin.mockResolvedValue({
      ok: true,
      data: { success: true, trackId: 'engine-track-1', builtInName: 'sampler', index: 0 },
    });
    mockEngine.setSamplerSingleSound.mockResolvedValue({
      ok: true,
      data: { success: true, trackId: 'engine-track-1', pluginIndex: 0, samplePath: '/lib/kick.wav' },
    });

    const host = makeOwnedHost();
    await host.setTrackDrumKit('engine-track-1', { samplePath: '/lib/kick.wav' });

    expect(mockEngine.loadBuiltInPlugin).toHaveBeenCalledWith('engine-track-1', 'sampler', 0);
    expect(mockEngine.setSamplerSingleSound).toHaveBeenCalledWith('engine-track-1', 0, '/lib/kick.wav', true);
  });

  it('reuses an existing sampler instead of stacking another one', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [
        { index: 0, name: 'Sampler', type: 'internal', pluginId: 'sampler', enabled: true, hasState: false },
        { index: 1, name: 'Volume & Pan Plugin', type: 'internal', pluginId: '', enabled: true, hasState: false },
      ],
    });
    mockEngine.setSamplerSingleSound.mockResolvedValue({
      ok: true,
      data: { success: true, trackId: 'engine-track-1', pluginIndex: 0, samplePath: '/lib/kick2.wav' },
    });

    const host = makeOwnedHost();
    await host.setTrackDrumKit('engine-track-1', { samplePath: '/lib/kick2.wav' });

    expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
    expect(mockEngine.setSamplerSingleSound).toHaveBeenCalledWith('engine-track-1', 0, '/lib/kick2.wav', true);
  });

  it('skips the restore-key write when the track has no scene (cannot scope scene data)', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.loadBuiltInPlugin.mockResolvedValue({
      ok: true, data: { success: true, trackId: 'engine-track-1', builtInName: 'sampler', index: 0 },
    });
    mockEngine.setSamplerSingleSound.mockResolvedValue({
      ok: true, data: { success: true, trackId: 'engine-track-1', pluginIndex: 0, samplePath: '/lib/kick.wav' },
    });
    mockDbGet.mockReturnValue({ id: 'db-uuid-1', scene_id: null });

    const host = makeOwnedHost();
    const ds = (host as unknown as { dataService: PluginDataService }).dataService;
    const setSpy = jest.spyOn(ds, 'set').mockImplementation(() => {});

    await host.setTrackDrumKit('engine-track-1', { samplePath: '/lib/kick.wav' });

    // Sampler still configured — the engine edit still carries the path —
    // but no scene-data row to scope without a scene id.
    expect(mockEngine.setSamplerSingleSound).toHaveBeenCalled();
    expect(setSpy).not.toHaveBeenCalled();
  });

  it('throws on missing/empty samplePath without touching the engine', async () => {
    const host = makeOwnedHost();
    await expect(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      host.setTrackDrumKit('engine-track-1', { samplePath: '' } as any),
    ).rejects.toThrow(PluginError);
    expect(mockEngine.loadBuiltInPlugin).not.toHaveBeenCalled();
    expect(mockEngine.setSamplerSingleSound).not.toHaveBeenCalled();
  });

  it('throws OWNERSHIP_VIOLATION when called on a track the plugin does not own', async () => {
    const host = makeOwnedHost();
    await expect(
      host.setTrackDrumKit('not-owned', { samplePath: '/lib/kick.wav' }),
    ).rejects.toThrow(/OWNERSHIP|own/i);
  });

  it('propagates an ENGINE_ERROR when the built-in sampler fails to load', async () => {
    mockEngine.getPluginList.mockResolvedValue({ ok: true, data: [] });
    mockEngine.loadBuiltInPlugin.mockResolvedValue({ ok: false, error: 'plugin scan failed' });

    const host = makeOwnedHost();
    await expect(
      host.setTrackDrumKit('engine-track-1', { samplePath: '/lib/kick.wav' }),
    ).rejects.toThrow(/Failed to load drum sampler/);
    expect(mockEngine.setSamplerSingleSound).not.toHaveBeenCalled();
  });

  it('propagates an ENGINE_ERROR when setSamplerSingleSound fails', async () => {
    mockEngine.getPluginList.mockResolvedValue({
      ok: true,
      data: [{ index: 0, name: 'Sampler', type: 'internal', pluginId: 'sampler', enabled: true, hasState: false }],
    });
    mockEngine.setSamplerSingleSound.mockResolvedValue({ ok: false, error: 'file missing' });

    const host = makeOwnedHost();
    await expect(
      host.setTrackDrumKit('engine-track-1', { samplePath: '/lib/missing.wav' }),
    ).rejects.toThrow(/Failed to configure drum sampler/);
  });
});

describe('PluginHostImpl.listAudioFiles', () => {
  beforeEach(() => {
    fsTree.clear();
    mockEngine.transportGetBPM.mockResolvedValue({ ok: true, data: 120 });
    mockEngine.transportGetState.mockResolvedValue({ ok: true, data: {} });
  });

  it('returns absolute .wav paths in a flat directory by default', async () => {
    fsTree.set('/lib/drums', [
      { name: 'kick.wav', isDir: false },
      { name: 'snare.wav', isDir: false },
      { name: 'notes.txt', isDir: false },
    ]);

    const host = new PluginHostImpl('listfiles-test');
    const result = await host.listAudioFiles('/lib/drums');
    expect(result.sort()).toEqual(['/lib/drums/kick.wav', '/lib/drums/snare.wav']);
  });

  it('does NOT descend into subdirectories when recursive is unset', async () => {
    fsTree.set('/lib/drums', [
      { name: 'top.wav', isDir: false },
      { name: 'kick', isDir: true },
    ]);
    fsTree.set('/lib/drums/kick', [
      { name: 'k1.wav', isDir: false },
    ]);

    const host = new PluginHostImpl('listfiles-test');
    const result = await host.listAudioFiles('/lib/drums');
    expect(result).toEqual(['/lib/drums/top.wav']);
  });

  it('walks subdirectories when recursive=true', async () => {
    fsTree.set('/lib/drums', [
      { name: 'kick', isDir: true },
      { name: 'snare', isDir: true },
    ]);
    fsTree.set('/lib/drums/kick', [
      { name: 'k1.wav', isDir: false },
      { name: 'k2.wav', isDir: false },
    ]);
    fsTree.set('/lib/drums/snare', [
      { name: 's1.wav', isDir: false },
    ]);

    const host = new PluginHostImpl('listfiles-test');
    const result = await host.listAudioFiles('/lib/drums', { recursive: true });
    expect(result.sort()).toEqual([
      '/lib/drums/kick/k1.wav',
      '/lib/drums/kick/k2.wav',
      '/lib/drums/snare/s1.wav',
    ]);
  });

  it('honours a custom extension list (case-insensitive)', async () => {
    fsTree.set('/lib/drums', [
      { name: 'a.wav', isDir: false },
      { name: 'b.aif', isDir: false },
      { name: 'c.AIF', isDir: false },
      { name: 'd.flac', isDir: false },
      { name: 'e.mp3', isDir: false },
    ]);

    const host = new PluginHostImpl('listfiles-test');
    const result = await host.listAudioFiles('/lib/drums', { extensions: ['.aif', '.flac'] });
    expect(result.sort()).toEqual([
      '/lib/drums/b.aif',
      '/lib/drums/c.AIF',
      '/lib/drums/d.flac',
    ]);
  });

  it('returns [] when the directory is missing (no throw)', async () => {
    const host = new PluginHostImpl('listfiles-test');
    const result = await host.listAudioFiles('/lib/does-not-exist');
    expect(result).toEqual([]);
  });

  it('throws VALIDATION_ERROR on empty rootPath', async () => {
    const host = new PluginHostImpl('listfiles-test');
    await expect(host.listAudioFiles('')).rejects.toThrow(PluginError);
  });
});
