import {
  BROWSER_IMPORTS_ROOT,
  BROWSER_PACKS_ROOT,
  getBrowserUserSampleRoots,
  listBrowserAudioFiles,
} from '../browserSampleRoots';
import type { ImportedBlobResult } from '../browserWavImport';

function makeBlob(fileName: string, sha256: string): ImportedBlobResult {
  return {
    fileName,
    sizeBytes: 1024,
    sha256,
    peaks: [0.1, 0.5],
    uploaded: false,
    storage: 'local-preview',
  };
}

describe('browserSampleRoots', () => {
  it('returns empty arrays when no imports or cached packs exist', () => {
    const emptyDeps = { getImportedBlobs: () => [], getCachedPackIds: () => [] };
    expect(getBrowserUserSampleRoots('drums', emptyDeps)).toEqual([]);
    expect(listBrowserAudioFiles(undefined, undefined, emptyDeps)).toEqual([]);
  });

  it('discovers imported wav entries and cached packs', () => {
    const deps = {
      getImportedBlobs: () => [
        makeBlob('kick_tight_01.wav', 'aaa'),
        makeBlob('snare_crack.aiff', 'bbb'),
      ],
      getCachedPackIds: () => ['starter-drums'],
    };

    expect(getBrowserUserSampleRoots('drums', deps)).toEqual([
      BROWSER_PACKS_ROOT,
      BROWSER_IMPORTS_ROOT,
    ]);
    expect(listBrowserAudioFiles(undefined, undefined, deps)).toEqual([
      `${BROWSER_IMPORTS_ROOT}/kick_tight_01.wav`,
      `${BROWSER_IMPORTS_ROOT}/snare_crack.aiff`,
      `${BROWSER_PACKS_ROOT}/starter-drums.bin`,
    ]);
    expect(listBrowserAudioFiles(BROWSER_IMPORTS_ROOT, undefined, deps)).toEqual([
      `${BROWSER_IMPORTS_ROOT}/kick_tight_01.wav`,
      `${BROWSER_IMPORTS_ROOT}/snare_crack.aiff`,
    ]);
  });

  it('filters by role, packId, and extension without case sensitivity', () => {
    const deps = {
      getImportedBlobs: () => [
        makeBlob('kick_sub.WAV', '111'),
        makeBlob('snare_room.wav', '222'),
        makeBlob('hihat_closed.flac', '333'),
      ],
      getCachedPackIds: () => ['starter-drums', 'ambient-pads'],
    };

    expect(listBrowserAudioFiles(undefined, { role: 'KICK' }, deps)).toEqual([
      `${BROWSER_IMPORTS_ROOT}/kick_sub.WAV`,
    ]);
    expect(listBrowserAudioFiles(undefined, { packId: 'ambient-pads' }, deps)).toEqual([
      `${BROWSER_PACKS_ROOT}/ambient-pads.bin`,
    ]);
    expect(listBrowserAudioFiles(undefined, { extension: 'wav' }, deps)).toEqual([
      `${BROWSER_IMPORTS_ROOT}/kick_sub.WAV`,
      `${BROWSER_IMPORTS_ROOT}/snare_room.wav`,
    ]);
    expect(
      listBrowserAudioFiles(undefined, { extensions: ['.flac', '.bin'] }, deps),
    ).toEqual([
      `${BROWSER_IMPORTS_ROOT}/hihat_closed.flac`,
      `${BROWSER_PACKS_ROOT}/starter-drums.bin`,
      `${BROWSER_PACKS_ROOT}/ambient-pads.bin`,
    ]);
  });

  it('handles null, undefined, and malformed args without throwing', () => {
    const deps = {
      getImportedBlobs: () => [makeBlob('clap.wav', '999')],
      getCachedPackIds: () => ['pack-a'],
    };

    expect(() => getBrowserUserSampleRoots(null, deps)).not.toThrow();
    expect(() => listBrowserAudioFiles(null, null, deps)).not.toThrow();
    expect(
      listBrowserAudioFiles(
        undefined,
        { role: 123, packId: {}, extension: null, extensions: [42, '', null] },
        deps,
      ),
    ).toEqual([
      `${BROWSER_IMPORTS_ROOT}/clap.wav`,
      `${BROWSER_PACKS_ROOT}/pack-a.bin`,
    ]);
    expect(listBrowserAudioFiles({ role: 'clap' }, undefined, deps)).toEqual([
      `${BROWSER_IMPORTS_ROOT}/clap.wav`,
    ]);
  });
});
