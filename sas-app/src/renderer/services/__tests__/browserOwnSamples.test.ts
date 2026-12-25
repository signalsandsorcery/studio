import { ownDrumPreset, ownPitchedPreset, ownSoundDigest, parseOwnSound } from '../../../shared/audio/own-sounds';
import type { UserSampleScanResult } from '../../../shared/types/user-samples.types';

const mockKept = new Map<string, Uint8Array>();
let mockFull = false;
jest.mock('../browserSamples', () => ({
  asWav: async (bytes: Uint8Array) => { if (bytes[0] === 0) throw Error('not audio'); return bytes; },
  keepAudio: async (wav: Uint8Array) => {
    if (mockFull) throw new DOMException('no room', 'QuotaExceededError');
    const sha = mockSha(wav);
    mockKept.set(sha, wav);
    return `browser-audio://opfs/${sha}`;
  },
}));
const mockSha = (bytes: Uint8Array): string => jest.requireActual<typeof import('node:crypto')>('node:crypto').createHash('sha256').update(Buffer.from(bytes)).digest('hex');
jest.mock('../browserWavImport', () => ({ sha256Hex: async (bytes: Uint8Array) => mockSha(bytes) }));

import { BrowserOwnSamples, MAX_OWN_FILES, MAX_OWN_FILE_BYTES } from '../browserOwnSamples';

const file = (path: string, content: string | Uint8Array = path, size?: number): File => {
  const bytes = typeof content === 'string' ? new Uint8Array(Buffer.from(content)) : content;
  return { name: path.split('/').at(-1), webkitRelativePath: path, size: size ?? bytes.length, arrayBuffer: async () => Uint8Array.from(bytes).buffer } as unknown as File;
};
/** A WAV whose `smpl` chunk names its key. */
function keyed(key: number): Uint8Array {
  const smpl = Buffer.alloc(44);
  smpl.write('smpl', 0, 'latin1');
  smpl.writeUInt32LE(36, 4);
  smpl.writeUInt32LE(key, 20);
  return Buffer.concat([Buffer.from('RIFF\x40\0\0\0WAVE', 'latin1'), smpl]);
}

function setup() {
  const warn = jest.fn();
  const own = new BrowserOwnSamples(warn);
  const scan = async (kind: string, files: File[]): Promise<UserSampleScanResult> => {
    const picking = own.invoke('dialog:select-directory', []);
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
    expect(input.webkitdirectory).toBe(true);
    Object.defineProperty(input, 'files', { value: files });
    input.dispatchEvent(new Event('change'));
    return (await own.invoke('user-samples:scan', [await picking, kind]) as { result: UserSampleScanResult }).result;
  };
  const commit = (found: UserSampleScanResult, more: object = {}) => own.invoke('user-samples:commit', [{
    scanId: found.scanId, packName: found.suggestedPackName, skipDuplicates: true,
    folderRoles: Object.fromEntries(found.groups.map(g => [g.sourceFolder, g.suggestedRole ?? ''])), ...more,
  }]);
  return { own, warn, scan, commit };
}
beforeEach(() => { localStorage.clear(); mockKept.clear(); mockFull = false; });

it('names a sound by its digest, for a drum and for a key', () => {
  const sha = 'a'.repeat(64);
  expect(parseOwnSound(ownDrumPreset(sha))).toEqual({ sha256: sha, root: null });
  expect(parseOwnSound(ownPitchedPreset(sha, 48))).toEqual({ sha256: sha, root: 48 });
  for (const bad of ['own:128:' + sha, 'own:drum:abc', 'grimoire:kick', undefined]) expect(parseOwnSound(bad)).toBeNull();
  expect(ownSoundDigest(`browser-own://drums/x/${sha}/kick/a.wav`, 'instruments')).toBeNull();
  expect(ownSoundDigest(`opfs://browser-packs/kick/${sha}.wav`)).toBeNull();
});

it('a folder of drums becomes a pack whose files stand under their roles', async () => {
  const { own, scan, commit } = setup();
  const heard: unknown[] = [];
  own.onProgress('user:drums', p => heard.push(p.status));
  own.onProgress('user:instruments', () => heard.push('wrong kind'));
  const found = await scan('drums', [
    file('My Kit/Kicks/Dusty 01.wav'), file('My Kit/Snares/Crack.wav'), file('My Kit/Zorp/x.wav'), file('My Kit/Kicks/b.mp3'),
    file('My Kit/readme.txt'), file('My Kit/.hidden/y.wav'),
  ]);
  expect(found).toMatchObject({ suggestedPackName: 'My Kit', totalImportableFiles: 3, skipped: { nonWavAudio: 1, nonWavFormats: ['mp3'], other: 1 } });
  expect(found.groups.map(g => [g.folderName, g.suggestedRole])).toEqual([['Kicks', 'kick'], ['Snares', 'snare-standard'], ['Zorp', null]]);
  expect(await commit(found)).toMatchObject({ success: true, importedFiles: 2, displayName: 'My Kit' });
  expect(heard).toEqual(['complete']);

  const [root] = own.roots('drums');
  expect(own.roots('instruments')).toEqual([]);
  const paths = own.audioFiles(root);
  // Web's stock snares are in the folder `snare`.
  expect(paths.map(p => p.split('/').slice(-2).join('/'))).toEqual(['kick/Dusty 01.wav', 'snare/Crack.wav']);
  expect(mockKept.has(ownSoundDigest(paths[0], 'drums')!)).toBe(true);
  expect(own.words(paths[0].replace('.wav', '.txt'))).toContain('dusty');
  expect(own.words('opfs://else/kick.txt')).toBeNull();
});

it('a FLAC file is taken beside WAV files, and is a WAV in the pack', async () => {
  const { own, scan, commit } = setup();
  const found = await scan('drums', [file('Kit/Kicks/Dusty.wav'), file('Kit/Kicks/Dusty.FLAC', 'other')]);
  expect(found).toMatchObject({ totalImportableFiles: 2, skipped: { nonWavAudio: 0 } });
  expect(await commit(found)).toMatchObject({ success: true, importedFiles: 2 });
  const paths = own.audioFiles(own.roots('drums')[0]);
  expect(paths.map(p => p.split('/').at(-1))).toEqual(['Dusty.wav', 'Dusty (2).wav']);
  expect(own.words(paths[1].replace('.wav', '.txt'))).toContain('dusty');
});

it('an instrument plays at the key its file says, then its name, then middle C', async () => {
  const { own, scan, commit } = setup();
  await commit(await scan('instruments', [file('Keys/Piano/in C3 file.wav', keyed(50)), file('Keys/Piano/Bell C3.wav'), file('Keys/Piano/plain.wav')]));
  const [root] = own.roots('instruments');
  expect(own.audioFiles(root)).toEqual([]);
  expect(own.library(root).folders.map(f => (f.manifest.zones as { root_midi: number }[])[0].root_midi)).toEqual([50, 48, 60]);
  expect(own.library(root).folders[0]).toMatchObject({ categoryId: 'pianos', manifest: { instrument_id: 'in C3 file', category_display: 'Pianos' } });
});

it('remembers a corrected folder and skips files it already has', async () => {
  const { scan, commit } = setup();
  const files = [file('Kit/Zorp/x.wav'), file('Kit/Zorp/y.wav')];
  await commit(await scan('drums', files), { folderRoles: { Zorp: 'clap' } });
  const again = await scan('drums', [...files, file('Kit/Zorp/z.wav')]);
  expect(again.groups[0]).toMatchObject({ suggestedRole: 'clap', suggestionSource: 'learned', duplicateCount: 2 });
  expect(await commit(again)).toMatchObject({ slug: 'kit-2', importedFiles: 1, skippedDuplicates: 2 });
  expect(await commit(await scan('drums', files))).toMatchObject({ success: false, error: expect.stringContaining('duplicates') });
});

it('names the files it left out, and adds nothing when there is no room', async () => {
  const { own, scan, commit, warn } = setup();
  const found = await scan('drums', [file('K/Kick/ok.wav'), file('K/Kick/bad.wav', new Uint8Array([0])), file('K/Kick/big.wav', 'big', MAX_OWN_FILE_BYTES + 1)]);
  expect(await commit(found)).toMatchObject({ success: true, importedFiles: 1 });
  expect(warn).toHaveBeenCalledWith('Some samples were left out', 'bad.wav, big.wav (over 20 MB)');
  mockFull = true;
  expect(await commit(await scan('drums', [file('L/Kick/new.wav')]))).toMatchObject({ success: false, error: expect.stringContaining('no room') });
  expect(own.roots('drums')).toHaveLength(1);
  mockFull = false;
  const many = await scan('drums', Array.from({ length: MAX_OWN_FILES }, (_, i) => file(`M/Kick/${i}.wav`)));
  expect(await commit(many)).toMatchObject({ success: false, error: expect.stringContaining(`you have 1, and this adds ${MAX_OWN_FILES}`) });
});

it('lists and removes a pack', async () => {
  const { own, scan, commit } = setup();
  await commit(await scan('drums', [file('K/Kick/a.wav', 'four')]));
  const { packs } = await own.invoke('user-samples:list-packs', []) as { packs: { packId: string }[] };
  expect(packs).toMatchObject([{ packId: 'user-drums-k', displayName: 'K', fileCount: 1, totalBytes: 4 }]);
  expect(await own.invoke('user-samples:remove-pack', [packs[0].packId])).toEqual({ success: true });
  expect(own.roots('drums')).toEqual([]);
  expect(own.handles('user-samples:backup')).toBe(false);
});

describe('on a phone, which gives files and no folders', () => {
  beforeEach(() => { window.matchMedia = ((query: string) => ({ matches: query === '(pointer: coarse)' })) as unknown as typeof window.matchMedia; });
  afterEach(() => { delete (window as { matchMedia?: unknown }).matchMedia; });
  const loose = (name: string): File => Object.assign(file(name), { webkitRelativePath: '' });
  async function pick(own: BrowserOwnSamples, files: File[]) {
    const picking = own.invoke('dialog:select-directory', []);
    const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
    expect([input.webkitdirectory, input.multiple]).toEqual([false, true]);
    Object.defineProperty(input, 'files', { value: files });
    input.dispatchEvent(new Event('change'));
    return await own.invoke('user-samples:scan', [await picking, 'drums']) as { success: boolean; error?: string; result: UserSampleScanResult };
  }

  it('sounds are sorted by what their own names say, and a choice made for them is not learned', async () => {
    const { own, commit } = setup();
    const { result } = await pick(own, ['Big Kick 01.wav', 'kick2.wav', 'Snare.wav', 'zorp.wav', 'song.mp3'].map(loose));
    expect(result.groups.map(g => [g.folderName, g.suggestedRole, g.fileCount])).toEqual(expect.arrayContaining([
      ['"kick" by name', 'kick', 2], ['Other names', null, 1],
    ]));
    expect(result.skipped.nonWavFormats).toEqual(['mp3']);
    expect(await commit(result, { folderRoles: Object.fromEntries(result.groups.map(g => [g.sourceFolder, 'tom'])) })).toMatchObject({ success: true, importedFiles: 4 });
    const [kept] = Object.keys(localStorage).filter(key => key.includes('own-samples')).map(key => JSON.parse(localStorage.getItem(key)!));
    expect(kept.packs[0].files.map((f: { role: string }) => f.role)).toEqual(['tom', 'tom', 'tom', 'tom']);
    expect(kept.learned.drums).toEqual({});
  });

  it('says what to choose when no WAV is among them', async () => {
    const { own } = setup();
    expect(await pick(own, [loose('song.mp3')])).toEqual({ success: false, error: expect.stringContaining('Choose WAV or FLAC files, or a ZIP') });
  });
});
