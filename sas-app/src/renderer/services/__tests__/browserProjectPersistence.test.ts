import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  anchorMixApply,
  deleteScene,
  duplicateScene,
  freezeScene,
  loadProjectState,
  performBrowserSaveProjectAs,
  saveSceneContractPrompt,
  saveSceneGenre,
  setSceneBars,
  setSceneTimeSignature,
  type StorageLike,
} from '../browserProjectPersistence';
import { buildSasplayZip } from '../browserSasplayExport';

class MemoryStorage implements StorageLike {
  private map = new Map<string, string>();
  public throwOnSet: Error | null = null;

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) throw this.throwOnSet;
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }
}

describe('browserProjectPersistence + Save As fixes', () => {
  let store: MemoryStorage;

  beforeEach(() => {
    store = new MemoryStorage();
  });

  it('persists scene genre, contractPrompt, bars, timeSignature, freeze, anchorMix, duplicate, and delete', () => {
    expect(saveSceneGenre('p1', 's1', 'ambient', store).success).toBe(true);
    expect(saveSceneContractPrompt('p1', 's1', 'warm analog pad', store).success).toBe(true);
    expect(setSceneBars('p1', 's1', 8, store).success).toBe(true);
    expect(setSceneTimeSignature('p1', 's1', '3/4', store).success).toBe(true);
    expect(freezeScene('p1', 's1', true, store).success).toBe(true);
    expect(anchorMixApply('p1', 's1', { lufs: -14 }, store).success).toBe(true);

    const dup = duplicateScene('p1', 's1', 's2', store);
    expect(dup.success).toBe(true);
    expect(dup.sceneId).toBe('s2');

    const loaded = loadProjectState('p1', store);
    expect(loaded.activeSceneId).toBe('s2');
    expect(loaded.scenes.s1).toMatchObject({
      genre: 'ambient',
      contractPrompt: 'warm analog pad',
      bars: 8,
      timeSignature: '3/4',
      frozen: true,
      anchorMix: { lufs: -14 },
    });
    expect(loaded.scenes.s2).toMatchObject({
      id: 's2',
      genre: 'ambient',
      bars: 8,
    });

    expect(deleteScene('p1', 's2', store).success).toBe(true);
    const afterDelete = loadProjectState('p1', store);
    expect(afterDelete.scenes.s2).toBeUndefined();
    expect(afterDelete.activeSceneId).toBe('s1');
  });

  it('propagates localStorage quota errors instead of swallowing them', () => {
    store.throwOnSet = new Error('QuotaExceededError');
    const res = saveSceneGenre('p1', 's1', 'techno', store);
    expect(res.success).toBe(false);
    expect(res.error).toContain('QuotaExceededError');
  });

  it('includes activeSceneId and scenes metadata in buildSasplayZip', () => {
    const zip = buildSasplayZip({
      projectId: 'p1',
      projectName: 'Demo',
      bpm: 124,
      beatsPerBar: 4,
      activeSceneId: 's1',
      scenes: [{ id: 's1', genre: 'ambient', bars: 8 }],
    });
    const text = new TextDecoder().decode(zip.bytes);
    expect(text).toContain('"activeSceneId": "s1"');
    expect(text).toContain('"genre": "ambient"');
  });

  it('performBrowserSaveProjectAs revokes blobUrl, includes scenes, and surfaces quota errors', () => {
    const revokeMock = jest.fn();
    const clickMock = jest.fn();
    const removeMock = jest.fn();
    const doc = {
      body: { appendChild: jest.fn() },
      createElement: jest.fn().mockReturnValue({
        href: '',
        download: '',
        rel: '',
        click: clickMock,
        remove: removeMock,
      }),
    };
    const urlApi = { revokeObjectURL: revokeMock };

    saveSceneGenre('p-save', 'scene-a', 'house', store);
    let capturedScenes: readonly Record<string, unknown>[] | undefined;
    const okRes = performBrowserSaveProjectAs({
      projectId: 'p-save',
      projectName: 'My Track',
      bpm: 120,
      beatsPerBar: 4,
      persistProjects: () => ({ ok: true }),
      persistActiveProject: () => ({ ok: true }),
      buildZip: (input) => {
        capturedScenes = input.scenes;
        return { fileName: 'My-Track.sasplay', blobUrl: 'blob:mock-zip-1' };
      },
      storage: store,
      doc,
      urlApi,
    });
    expect(okRes.success).toBe(true);
    expect(capturedScenes).toHaveLength(1);
    expect(clickMock).toHaveBeenCalledTimes(1);
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(revokeMock).toHaveBeenCalledWith('blob:mock-zip-1');

    const errRes = performBrowserSaveProjectAs({
      projectId: 'p-save',
      projectName: 'Fail Track',
      bpm: 120,
      persistProjects: () => ({ ok: false, error: 'QuotaExceededError' }),
      persistActiveProject: () => ({ ok: true }),
      buildZip: () => ({ fileName: 'x.sasplay', blobUrl: null }),
      storage: store,
      doc,
      urlApi,
    });
    expect(errRes.success).toBe(false);
    expect(errRes.error).toContain('QuotaExceededError');
  });

  it('always revokes zip.blobUrl even when doc is undefined (headless/no-DOM path)', () => {
    const store = new MemoryStorage();
    const revokeMock = jest.fn();
    const res = performBrowserSaveProjectAs({
      projectId: 'p-headless',
      projectName: 'Headless Track',
      bpm: 120,
      persistProjects: () => ({ ok: true }),
      persistActiveProject: () => ({ ok: true }),
      buildZip: () => ({ fileName: 'Headless-Track.sasplay', blobUrl: 'blob:headless-1' }),
      storage: store,
      doc: undefined,
      urlApi: { revokeObjectURL: revokeMock },
    });
    expect(res.success).toBe(true);
    expect(revokeMock).toHaveBeenCalledTimes(1);
    expect(revokeMock).toHaveBeenCalledWith('blob:headless-1');
  });
});
