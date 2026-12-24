/**
 * PluginHostImpl.readTextFile (SDK 1.4.0 addition).
 *
 * The instrument-generator plugin uses this to read manifest.json and
 * sibling .txt prompt files from the renderer process — Electron context
 * isolation prevents the renderer from doing `import('fs/promises')`
 * directly, so all FS access has to round-trip through the main process.
 *
 * Contract:
 *   - happy path: returns file contents (utf-8)
 *   - an installed plugin gets only the sample packs, its own data folder and what the user picked
 *   - a file above the limit is refused before it is read
 *   - missing file / permission / any read error: returns null (no throw)
 *   - empty absolutePath: throws PluginError('VALIDATION_ERROR') — caller bug
 */

import { describe, it, expect, beforeEach, afterAll, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Minimal mocks for PluginHostImpl construction (it doesn't touch the
// engine or DB for readTextFile, but the constructor pulls these in).
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockImplementation(() => () => {}),
}));
jest.mock('../llm-service', () => ({
  LLMService: { getInstance: jest.fn().mockReturnValue({ isAvailable: () => true, generate: () => Promise.resolve('') }) },
}));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
const mockRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sas-plugin-reads-')));
jest.mock('os', () => ({ ...jest.requireActual<typeof import('os')>('os'), homedir: () => mockRoot }));
jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths'),
  getConsistentUserDataPath: () => mockRoot,
}));
const mockPick = jest.fn<() => Promise<{ canceled: boolean; filePaths: string[] }>>();
jest.mock('electron', () => ({ dialog: { showOpenDialog: () => mockPick() }, BrowserWindow: { getAllWindows: () => [] } }));
jest.mock('../pack-download-service', () => ({
  PackDownloadService: { getAvailablePacks: () => [{ packId: 'drums' }], getSampleRoot: () => path.join(mockRoot, 'packs', 'drums') },
}));
jest.mock('../user-sample-library-service', () => ({
  UserSampleLibraryService: { getPackRoots: async (kind: string) => [path.join(mockRoot, 'user-samples', kind, 'mine')] },
}));
const mockBuiltIn = new Set<string>();
jest.mock('../plugin-registry', () => ({
  PluginRegistry: { getInstance: () => ({ get: (id: string) => ({ manifest: { builtIn: mockBuiltIn.has(id) } }) }) },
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
import { PluginError } from '../../../shared/types/plugin-sdk.types';

const put = (at: string, text = 'text'): string => {
  const file = path.join(mockRoot, at);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const refused = { code: 'VALIDATION_ERROR', message: expect.stringContaining('Path not allowed') };

afterAll(() => fs.rmSync(mockRoot, { recursive: true, force: true }));

describe('PluginHostImpl.readTextFile', () => {
  let host: PluginHostImpl;
  beforeEach(() => {
    mockBuiltIn.clear();
    host = new PluginHostImpl('@someone/their-panel');
    host._setCapabilities({ fileDialog: true });
  });

  it('gives an installed plugin the packs, the user\'s own packs and its data folder', async () => {
    expect(await host.readTextFile(put('packs/drums/kick/k.txt', 'a deep kick'))).toBe('a deep kick');
    expect(await host.readTextFile(put('user-samples/instruments/mine/keys/a.txt', 'keys'))).toBe('keys');
    const own = path.join(host.getDataDirectory(), 'notes.txt');
    fs.writeFileSync(own, 'mine');
    expect(await host.readTextFile(own)).toBe('mine');
  });

  it('refuses any other file, also by way of .. and through a link, and the listing of a folder', async () => {
    const secret = put('private/key.txt', 'secret');
    put('packs/drums/kick/k.txt');
    await expect(host.readTextFile(secret)).rejects.toMatchObject(refused);
    await expect(host.readTextFile(`${mockRoot}/packs/drums/../../private/key.txt`)).rejects.toMatchObject(refused);
    const link = path.join(host.getDataDirectory(), 'link.txt');
    fs.symlinkSync(secret, link);
    await expect(host.readTextFile(link)).rejects.toMatchObject(refused);
    await expect(host.readTextFile(put('packs/drums-more/x.txt'))).rejects.toMatchObject(refused); // a neighbour with the same beginning
    await expect(host.listAudioFiles(path.dirname(secret), { recursive: true })).rejects.toMatchObject(refused);
    await expect(host.scanInstrumentLibrary(path.dirname(secret))).rejects.toMatchObject(refused);
  });

  it('gives what the user picked, to the plugin it was picked for', async () => {
    const story = put('documents/story.md', 'once');
    put('documents/other.md');
    await expect(host.readTextFile(story)).rejects.toMatchObject(refused);
    mockPick.mockResolvedValueOnce({ canceled: true, filePaths: [story] });
    await host.showOpenDialog({ title: 'Pick' });
    await expect(host.readTextFile(story)).rejects.toMatchObject(refused);
    mockPick.mockResolvedValueOnce({ canceled: false, filePaths: [story] });
    await host.showOpenDialog({ title: 'Pick' });
    expect(await host.readTextFile(story)).toBe('once');
    await expect(host.readTextFile(path.join(mockRoot, 'documents/other.md'))).rejects.toMatchObject(refused);
    await expect(new PluginHostImpl('@someone/else').readTextFile(story)).rejects.toMatchObject(refused);
  });

  it('lets a built-in panel read any path, as before', async () => {
    mockBuiltIn.add('@someone/their-panel');
    expect(await host.readTextFile(put('private/key.txt', 'a story'))).toBe('a story');
  });

  it('refuses a file that is too large before reading it, for a built-in panel too', async () => {
    mockBuiltIn.add('@someone/their-panel');
    const large = put('packs/drums/large.txt', '');
    fs.truncateSync(large, 20 * 1024 * 1024);
    await expect(host.readTextFile(large)).rejects.toMatchObject({ code: 'VALIDATION_ERROR', message: 'The file is too large to read as text: 20 MB, and 16 MB is the most.' });
  });

  it('returns null for a missing file and for a folder (no throw)', async () => {
    expect(await host.readTextFile(path.join(mockRoot, 'packs/drums/missing.txt'))).toBeNull();
    put('packs/drums/kick/k.txt');
    expect(await host.readTextFile(path.join(mockRoot, 'packs/drums/kick'))).toBeNull();
  });

  it('throws VALIDATION_ERROR on empty absolutePath (caller bug)', async () => {
    await expect(host.readTextFile('')).rejects.toThrow(PluginError);
  });
});
