/**
 * S-346: findSceneBySelector never resolves, or offers, something that is not one of this project's scenes.
 *
 * scene.list returns deck clones (`perf_<scene uuid>`, parented under a deck folder), the track pool and folders left
 * from other projects. With the project's scenes known the selector already kept only folders named after them, but
 * its not-found envelope fell back to the RAW engine list when none of them showed (an agent then picked a clone and
 * export_audio rendered it), a `perf_<uuid>` selector could fuzzy-match the scene it copies, and with no DB scenes
 * the whole raw list was selectable.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

let mockSceneList: Array<{ id: string; name: string; muted?: boolean; solo?: boolean; trackIds?: string[] }> = [];

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      getSceneList: () => Promise.resolve({ ok: true, data: mockSceneList }),
      getTrackList: () => Promise.resolve({ ok: true, data: [] }),
    }),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => ({ id: 'p1', name: 'Test', activeSceneId: null }),
  },
}));

import { findSceneBySelector } from '../prerequisites';

function listed(result: Awaited<ReturnType<typeof findSceneBySelector>>): Array<Record<string, unknown>> {
  if (result.ok) throw new Error('expected a failure envelope');
  return (result.errorResult.changes?.availableScenes ?? []) as Array<Record<string, unknown>>;
}

// S-591C: the "this project's scenes known" cases are gone: those DB scenes came from the legacy binding store
// (listScenesInCurrentProject), which is retired and never read (D-672), so the legacy source always has none.
// The core source's scenes are its document's (core resolver tests).

describe('S-346: findSceneBySelector with no DB scenes (the legacy fallback)', () => {
  beforeEach(() => {
    mockSceneList = [
      { id: 's-1', name: 'Verse' },
      { id: '2001', name: 'perf_Verse' },
      { id: '9000', name: '__pool' },
    ];
  });

  it('a clone id is not selectable', async () => {
    const result = await findSceneBySelector('2001', 'export_audio');
    expect(result.ok).toBe(false);
  });

  it('neither clones nor the pool are offered as scenes', async () => {
    const result = await findSceneBySelector('Bridge', 'export_audio');
    expect(result.ok).toBe(false);
    expect(listed(result).map((s) => s.id)).toEqual(['s-1']);
  });

  it('an engine scene still resolves by name', async () => {
    const result = await findSceneBySelector('Verse', 'export_audio');
    expect(result).toMatchObject({ ok: true, sceneId: 's-1' });
  });
});
