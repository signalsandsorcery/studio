import { STORAGE_FULL } from '../browserStoredRecords';
import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  activeSceneOf,
  createSceneInBrowser,
  deleteScene,
  duplicateScene,
  freezeScene,
  loadProjectState,
  performBrowserSaveProjectAs,
  SCENE_NOT_FOUND,
  saveProjectState,
  saveSceneChordProgression,
  saveSceneContractPrompt,
  saveSceneExtractionAudit,
  saveSceneGenre,
  setSceneBars,
  setSceneName,
  setSceneTimeSignature,
  type PersistResult,
  type StorageLike,
} from '../browserProjectPersistence';
import { buildSasplayZip } from '../browserSasplayExport';

/** A stored project that has these scenes; the first is the active one. An edit never makes a scene. */
function seedScenes(projectId: string, ids: string[], storage?: StorageLike): void {
  const updatedAt = new Date(0).toISOString();
  saveProjectState({
    projectId, activeSceneId: ids[0], updatedAt,
    scenes: Object.fromEntries(ids.map(id => [id, { id, updatedAt }])),
  }, storage);
}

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

  it('persists scene genre, contractPrompt, bars, timeSignature, freeze, duplicate, and delete', () => {
    seedScenes('p1', ['s1'], store);
    expect(saveSceneGenre('p1', 's1', 'ambient', store).success).toBe(true);
    expect(saveSceneContractPrompt('p1', 's1', 'warm analog pad', store).success).toBe(true);
    expect(setSceneBars('p1', 's1', 8, store).success).toBe(true);
    expect(setSceneTimeSignature('p1', 's1', '3/4', store).success).toBe(true);
    expect(freezeScene('p1', 's1', true, store).success).toBe(true);

    const dup = duplicateScene('p1', 's1', 's2', store);
    expect(dup.success).toBe(true);
    expect(dup.sceneId).toBe('s2');

    const loaded = loadProjectState('p1', store);
    // The copy is added; the scene that was active stays active. The Duplicate control activates the copy itself.
    expect(loaded.activeSceneId).toBe('s1');
    expect(loaded.scenes.s1).toMatchObject({
      genre: 'ambient',
      contractPrompt: 'warm analog pad',
      bars: 8,
      timeSignature: '3/4',
      frozen: true,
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
    seedScenes('p1', ['s1'], store);
    store.throwOnSet = new Error('QuotaExceededError');
    const res = saveSceneGenre('p1', 's1', 'techno', store);
    expect(res.success).toBe(false);
    expect(res.error).toBe(STORAGE_FULL);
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
      createElement: jest.fn((_tag: string) => ({
        href: '',
        download: '',
        rel: '',
        click: clickMock,
        remove: removeMock,
      })),
    };
    const urlApi = { revokeObjectURL: revokeMock };

    seedScenes('p-save', ['scene-a'], store);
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

  it('guards against prototype-pollution keys in scene IDs and stored payloads', () => {
    for (const badId of ['__proto__', 'constructor', 'prototype']) {
      expect(saveSceneGenre('p-proto', badId, 'techno', store).success).toBe(false);
      expect(deleteScene('p-proto', badId, store).success).toBe(false);
      expect(duplicateScene('p-proto', badId, 'safe-copy', store).success).toBe(false);
      expect(duplicateScene('p-proto', 'safe-src', badId, store).success).toBe(false);
    }

    store.setItem(
      'sas_browser_project_state::p-proto-load',
      '{"projectId":"p-proto-load","activeSceneId":"__proto__","scenes":{"__proto__":{"id":"__proto__"},"constructor":{"id":"constructor"},"ok":{"id":"ok","updatedAt":"2026-01-01T00:00:00Z"}}}',
    );
    const loaded = loadProjectState('p-proto-load', store);
    expect(loaded.activeSceneId).toBeNull();
    expect(Object.keys(loaded.scenes)).toEqual(['ok']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('clamps setSceneBars to finite integer bounds 1..64', () => {
    seedScenes('p-bars', ['s1'], store);
    expect(setSceneBars('p-bars', 's1', 0, store).state?.scenes.s1.bars).toBe(1);
    expect(setSceneBars('p-bars', 's1', -12, store).state?.scenes.s1.bars).toBe(1);
    expect(setSceneBars('p-bars', 's1', 999, store).state?.scenes.s1.bars).toBe(64);
    expect(setSceneBars('p-bars', 's1', 7.6, store).state?.scenes.s1.bars).toBe(8);
    expect(setSceneBars('p-bars', 's1', Number.NaN, store).state?.scenes.s1.bars).toBe(4);
    expect(setSceneBars('p-bars', 's1', Number.POSITIVE_INFINITY, store).state?.scenes.s1.bars).toBe(4);
  });

  it('validates timeSignature against /^\\d+\\/\\d+$/', () => {
    seedScenes('p-ts', ['s1'], store);
    expect(setSceneTimeSignature('p-ts', 's1', '7/8', store).success).toBe(true);
    expect(loadProjectState('p-ts', store).scenes.s1.timeSignature).toBe('7/8');
    expect(setSceneTimeSignature('p-ts', 's1', ' 3/4 ', store).state?.scenes.s1.timeSignature).toBe('3/4');

    for (const bad of ['', 'four/four', '4', '4/4/4', '3 / 4', '-4/4']) {
      expect(setSceneTimeSignature('p-ts', 's1', bad, store).success).toBe(false);
    }
    expect(loadProjectState('p-ts', store).scenes.s1.timeSignature).toBe('3/4');
  });

  it('rejects non-object JSON payloads safely on load', () => {
    for (const raw of ['null', '[]', '"hello"', '42', 'true']) {
      store.setItem('sas_browser_project_state::p-bad', raw);
      const loaded = loadProjectState('p-bad', store);
      expect(loaded.projectId).toBe('p-bad');
      expect(loaded.activeSceneId).toBeNull();
      expect(loaded.scenes).toEqual({});
    }
  });

  it('supports Add Scene -> Duplicate -> Delete lifecycle via createSceneInBrowser, duplicateScene, deleteScene', () => {
    const crudStore = new MemoryStorage();
    const s1 = createSceneInBrowser('p-crud', '', '#6af2c5', crudStore);
    expect(s1.success).toBe(true);
    expect(s1.sceneId).toBeTruthy();
    expect(s1.state?.scenes[s1.sceneId!]?.name).toBe('Scene 1');

    const s2 = createSceneInBrowser('p-crud', '', undefined, crudStore);
    expect(s2.success).toBe(true);
    expect(s2.state?.scenes[s2.sceneId!]?.name).toBe('Scene 2');
    expect(Object.keys(s2.state?.scenes ?? {})).toHaveLength(2);

    const dup = duplicateScene('p-crud', s2.sceneId!, 'scene-2-copy', crudStore);
    expect(dup.success).toBe(true);
    expect(dup.sceneId).toBe('scene-2-copy');
    expect(dup.state?.scenes['scene-2-copy']?.name).toBe('Scene 2 (Copy)');
    expect(Object.keys(dup.state?.scenes ?? {})).toHaveLength(3);

    const del = deleteScene('p-crud', 'scene-2-copy', crudStore);
    expect(del.success).toBe(true);
    expect(del.state?.scenes['scene-2-copy']).toBeUndefined();
    expect(Object.keys(del.state?.scenes ?? {})).toHaveLength(2);
    expect(del.state?.activeSceneId).toBeTruthy();
  });

  it('recovers gracefully from corrupt/truncated JSON and throwing getItem without crashing', () => {
    for (const corrupt of ['{', '{"scenes":', 'not-json-at-all', '{bad: true}']) {
      store.setItem('sas_browser_project_state::p-corrupt', corrupt);
      const loaded = loadProjectState('p-corrupt', store);
      expect(loaded.projectId).toBe('p-corrupt');
      expect(loaded.activeSceneId).toBeNull();
      expect(loaded.scenes).toEqual({});
    }

    const throwingStore: StorageLike = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {},
      removeItem: () => {},
    };
    const loaded = loadProjectState('p-sec', throwingStore);
    expect(loaded.projectId).toBe('p-sec');
    expect(loaded.activeSceneId).toBeNull();
    expect(loaded.scenes).toEqual({});
  });

  it('knows a full storage by its name even when the message is empty', () => {
    seedScenes('p-quota-dom', ['s1'], store);
    const quotaErr = Object.assign(new Error(''), { name: 'QuotaExceededError' });
    store.throwOnSet = quotaErr;
    const res = saveSceneGenre('p-quota-dom', 's1', 'dnb', store);
    expect(res.success).toBe(false);
    expect(res.error).toBe(STORAGE_FULL);

    const geckoQuota = Object.assign(new Error(''), { name: 'NS_ERROR_DOM_QUOTA_REACHED' });
    store.throwOnSet = geckoQuota;
    const res2 = saveSceneGenre('p-quota-dom', 's1', 'dnb', store);
    expect(res2.success).toBe(false);
    expect(res2.error).toBe(STORAGE_FULL);
  });

  it('rejects whitespace-padded unsafe scene/project IDs and strips them on load', () => {
    for (const badId of [' __proto__ ', ' constructor ', ' prototype ', '   ']) {
      expect(saveSceneGenre('p-pad', badId, 'ambient', store).success).toBe(false);
      expect(saveSceneGenre(badId, 's1', 'ambient', store).success).toBe(false);
      expect(deleteScene('p-pad', badId, store).success).toBe(false);
      expect(duplicateScene('p-pad', badId, 'safe', store).success).toBe(false);
      expect(duplicateScene('p-pad', 'safe', badId, store).success).toBe(false);
      expect(createSceneInBrowser(badId, 'Name', undefined, store).success).toBe(false);
    }
    expect(saveSceneGenre('p-pad', '', 'ambient', store).success).toBe(false);
    expect(saveSceneGenre('', 's1', 'ambient', store).success).toBe(false);

    store.setItem(
      'sas_browser_project_state::p-pad-load',
      '{"projectId":"p-pad-load","activeSceneId":" __proto__ ","scenes":{" __proto__ ":{"id":"x"},"   ":{"id":"y"},"valid":{"id":"valid","updatedAt":"2026-01-01T00:00:00Z"}}}',
    );
    const loaded = loadProjectState('p-pad-load', store);
    expect(loaded.activeSceneId).toBeNull();
    expect(Object.keys(loaded.scenes)).toEqual(['valid']);

    store.setItem('sas_browser_project_state:: __proto__ ', '{"projectId":" __proto__ ","scenes":{"a":{"id":"a"}}}');
    const badProjLoaded = loadProjectState(' __proto__ ', store);
    expect(badProjLoaded.activeSceneId).toBeNull();
    expect(badProjLoaded.scenes).toEqual({});
  });

  // #683 row 82: an edit changes the scene it names and nothing else. Only switchActiveScene, and adding a scene
  // to a project that has none, change which scene is active.
  describe('an edit of a scene', () => {
    const edits: [string, (sceneId: string) => PersistResult][] = [
      ['saveSceneGenre', id => saveSceneGenre('p-edit', id, 'house', store)],
      ['saveSceneContractPrompt', id => saveSceneContractPrompt('p-edit', id, 'warm lofi', store)],
      ['saveSceneChordProgression', id => saveSceneChordProgression('p-edit', id,
        { key: { tonic: 'A', mode: 'minor' }, chords: ['A:min'] }, store)],
      ['freezeScene', id => freezeScene('p-edit', id, true, store)],
      ['setSceneBars', id => setSceneBars('p-edit', id, 8, store)],
      ['setSceneTimeSignature', id => setSceneTimeSignature('p-edit', id, '3/4', store)],
      ['saveSceneExtractionAudit', id => saveSceneExtractionAudit('p-edit', id, { tempo: 140 }, store)],
      ['setSceneName', id => setSceneName('p-edit', id, 'Chorus', store)],
    ];

    it.each(edits)('%s on a scene that is not active leaves the active scene alone', (_name, call) => {
      seedScenes('p-edit', ['s1', 's2'], store);
      const before = loadProjectState('p-edit', store);
      const res = call('s2');
      expect(res).toMatchObject({ success: true, sceneId: 's2' });
      const after = loadProjectState('p-edit', store);
      expect(after.activeSceneId).toBe('s1');
      expect(after.scenes.s1).toEqual(before.scenes.s1);
      expect(after.scenes.s2).not.toEqual(before.scenes.s2);
    });

    it.each(edits)('%s refuses a scene the project does not have and writes nothing', (_name, call) => {
      seedScenes('p-edit', ['s1', 's2'], store);
      const before = store.getItem('sas_browser_project_state::p-edit');
      expect(call('gone')).toEqual({ success: false, error: SCENE_NOT_FOUND });
      expect(store.getItem('sas_browser_project_state::p-edit')).toBe(before);
    });

    it.each(edits)('%s makes no scene in a project that has none', (_name, call) => {
      expect(call('s1')).toEqual({ success: false, error: SCENE_NOT_FOUND });
      expect(store.getItem('sas_browser_project_state::p-edit')).toBeNull();
    });

    it('deleteScene and duplicateScene refuse a scene the project does not have, with the same word', () => {
      seedScenes('p-edit', ['s1', 's2'], store);
      const before = store.getItem('sas_browser_project_state::p-edit');
      expect(deleteScene('p-edit', 'gone', store)).toEqual({ success: false, error: SCENE_NOT_FOUND });
      expect(duplicateScene('p-edit', 'gone', undefined, store)).toEqual({ success: false, error: SCENE_NOT_FOUND });
      expect(store.getItem('sas_browser_project_state::p-edit')).toBe(before);
      // Also when it would be the last scene: there is nothing to keep.
      seedScenes('p-one', ['s1'], store);
      expect(deleteScene('p-one', 'gone', store)).toEqual({ success: false, error: SCENE_NOT_FOUND });
      expect(deleteScene('p-one', 's1', store)).toMatchObject({ success: false, error: 'Cannot delete the last remaining scene' });
    });
  });

  it('handles throwing globalThis.localStorage getter gracefully', () => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError');
      },
    });
    try {
      const loaded = loadProjectState('p-no-ls');
      expect(loaded.activeSceneId).toBeNull();
      expect(loaded.scenes).toEqual({});
      const saved = saveSceneGenre('p-no-ls', 's1', 'house');
      expect(saved.success).toBe(false);
      expect(saved.error).toMatch(/^Your browser doesn't let this page save\./);
    } finally {
      if (desc) {
        Object.defineProperty(globalThis, 'localStorage', desc);
      } else {
        delete (globalThis as Record<string, unknown>).localStorage;
      }
    }
  });
});

describe('activeSceneOf', () => {
  it('follows every change of the stored project and does not parse it again without one', () => {
    const storage = new MemoryStorage();
    seedScenes('song', ['verse', 'chorus'], storage);
    seedScenes('other', ['intro'], storage);
    expect(activeSceneOf('song', storage)).toBe('verse');
    const parse = jest.spyOn(JSON, 'parse');
    expect(activeSceneOf('song', storage)).toBe('verse');
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
    expect(activeSceneOf('other', storage)).toBe('intro');
    saveProjectState({ ...loadProjectState('song', storage), activeSceneId: 'chorus' }, storage);
    expect(activeSceneOf('song', storage)).toBe('chorus');
    expect(activeSceneOf('nothing', storage)).toBeNull();
  });
});
