/**
 * Auto-arrangement sync for Web/Mobile Lab: projects without a custom saved arrangement
 * automatically track Compose scenes, scene bars, tracks, and song name in real time, and
 * notify ArrangementPane (`arrangement:playback-event` `built`) after Compose edits.
 */
import { asArrangementId, orderedInstances, seedDoc } from '@signalsandsorcery/arranger-contract';
import { createBrowserArrangement, catalogOf } from '../browserArrangement';
import type { BrowserAudioEngine } from '../browserAudioEngine';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { loadProjectState, saveProjectState } from '../browserProjectPersistence';
import { activeProjectKey, type BrowserProjectSession } from '../browserProjectSession';

function makeSession(projectId: string) {
  const session = {
    id: () => projectId,
    assertCurrent: () => undefined,
    settled: async () => undefined,
    afterEdit: undefined as (() => void) | undefined,
    afterStep: undefined as (() => void) | undefined,
    write: async <T>(apply: () => T): Promise<T> => {
      const result = apply();
      session.afterEdit?.();
      return result;
    },
  };
  return session as unknown as BrowserProjectSession & {
    afterEdit?: () => void;
    write<T>(apply: () => T): Promise<T>;
  };
}

function makeEngine() {
  return {
    setArranger: jest.fn(),
    getState: () => ({ bpm: 128, playing: false }),
    soundRate: () => 48_000,
    contextNow: () => 0,
    stop: jest.fn(),
    resume: async () => undefined,
    arrangerStarted: jest.fn(),
  } as unknown as BrowserAudioEngine;
}

describe('BrowserArrangement auto-arrangement reactivity', () => {
  beforeEach(() => {
    localStorage.clear();
    getBrowserPluginStateStore().clearTracksAndSceneData();
  });

  it('seeds auto-<projectId>, updates live when scenes/tracks/bars change, and emits built', async () => {
    const projectId = 'p-auto';
    localStorage.setItem(activeProjectKey, projectId);
    saveProjectState({
      projectId,
      activeSceneId: 's1',
      bpm: 128,
      updatedAt: '2026-12-26T00:00:00.000Z',
      scenes: {
        s1: { id: 's1', name: 'Intro', bars: 4, timeSignature: '4/4', updatedAt: '2026-12-26T00:00:00.000Z' },
      },
    });

    const session = makeSession(projectId);
    const arrangement = createBrowserArrangement(session, makeEngine(), {
      songName: () => 'Night Drive',
      setSceneLevels: async () => ({ success: true }),
      account: {
        signedIn: async () => false,
        request: async () => {
          throw new Error('unexpected request');
        },
        origin: () => 'https://signalsandsorceryapi.com',
      },
    });

    const builtEvents: Array<{ type: string; projectId?: string; arrangementId?: string }> = [];
    arrangement.on<{ type: string; projectId?: string; arrangementId?: string }>(
      'arrangement:playback-event',
      (event) => builtEvents.push(event),
    );

    const initial = await arrangement.getView(projectId);
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;
    expect(initial.data.doc?.id).toBe(`auto-${projectId}`);
    expect(initial.data.doc?.name).toBe('Night Drive');
    expect(orderedInstances(initial.data.doc!)).toHaveLength(1);

    // Add Scene 2, change Scene 1 bars, and add a drum track via session.write()
    await session.write(() => {
      const state = loadProjectState(projectId);
      saveProjectState({
        ...state,
        scenes: {
          s1: { ...state.scenes.s1, bars: 8 },
          s2: { id: 's2', name: 'Drop', bars: 4, timeSignature: '4/4', updatedAt: '2026-12-26T00:01:00.000Z' },
        },
      });
      getBrowserPluginStateStore().addTrack('drums', { sceneId: 's1', name: 'Drums 1' });
      return { success: true };
    });

    expect(builtEvents.some((e) => e.type === 'built' && e.arrangementId === `auto-${projectId}`)).toBe(true);

    const updated = await arrangement.getView(projectId);
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    const instances = orderedInstances(updated.data.doc!);
    expect(instances).toHaveLength(2);
    expect(updated.data.doc?.variants[instances[0].variantId].lengthBars).toBe(8);
    expect(updated.data.doc?.variants[instances[1].variantId].sceneId).toBe('s2');
    expect(updated.data.catalog.tracks).toHaveLength(1);
  });

  it('preserves a custom arrangement untouched across Compose edits', async () => {
    const projectId = 'p-custom';
    localStorage.setItem(activeProjectKey, projectId);
    getBrowserPluginStateStore().clearTracksAndSceneData();
    saveProjectState({
      projectId,
      activeSceneId: 's1',
      bpm: 120,
      updatedAt: '2026-12-26T00:00:00.000Z',
      scenes: {
        s1: { id: 's1', name: 'Verse', bars: 4, timeSignature: '4/4', updatedAt: '2026-12-26T00:00:00.000Z' },
      },
    });
    const custom = seedDoc(catalogOf(loadProjectState(projectId)), null, {
      projectId,
      arrangementId: asArrangementId('custom-desktop-arr'),
      name: 'My Custom Arrangement',
    });
    saveProjectState({ ...loadProjectState(projectId), arrangement: custom });

    const session = makeSession(projectId);
    const arrangement = createBrowserArrangement(session, makeEngine(), {
      songName: () => 'Other Name',
      setSceneLevels: async () => ({ success: true }),
      account: {
        signedIn: async () => false,
        request: async () => {
          throw new Error('unexpected request');
        },
        origin: () => 'https://signalsandsorceryapi.com',
      },
    });

    await session.write(() => {
      const state = loadProjectState(projectId);
      saveProjectState({
        ...state,
        scenes: {
          ...state.scenes,
          s2: { id: 's2', name: 'Chorus', bars: 4, timeSignature: '4/4', updatedAt: '2026-12-26T00:01:00.000Z' },
        },
      });
      return { success: true };
    });

    const view = await arrangement.getView(projectId);
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.data.doc?.id).toBe('custom-desktop-arr');
    expect(view.data.doc?.name).toBe('My Custom Arrangement');
    expect(orderedInstances(view.data.doc!)).toHaveLength(1);
  });
});
