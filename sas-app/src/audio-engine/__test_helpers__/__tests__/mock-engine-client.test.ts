/**
 * Tests for the in-memory EngineClient mock — Phase 5F.
 */

import { createMockEngine } from '../mock-engine-client';
import {
  setSharedEngineOverride,
  getEngineOverride,
  hasSharedEngineOverride,
} from '../../engine-client';

afterEach(() => {
  setSharedEngineOverride(null);
});

describe('createMockEngine — scenes', () => {
  it('createScene assigns a stable id and lists it in getSceneList', async () => {
    const { state, engine } = createMockEngine();
    const r = await engine.createScene('Verse');
    expect(r.ok).toBe(true);
    const id = r.data as string;
    expect(state.scenes.has(id)).toBe(true);

    const list = await engine.getSceneList();
    expect(list.ok).toBe(true);
    const names = (list.data as Array<{ name: string }>).map((s) => s.name);
    expect(names).toEqual(['Verse']);
  });

  it('getSceneInfo includes track membership', async () => {
    const { engine } = createMockEngine();
    const sceneRes = await engine.createScene('A');
    const sceneId = sceneRes.data as string;
    const trackRes = await engine.createTrack('Bass');
    const trackId = trackRes.data as string;
    await engine.addTrackToScene(trackId, sceneId);

    const info = await engine.getSceneInfo(sceneId);
    expect(info.ok).toBe(true);
    const data = info.data as { trackIds: string[] };
    expect(data.trackIds).toEqual([trackId]);
  });

  it('deleteScene clears active scene if it was the one deleted', async () => {
    const { state, engine } = createMockEngine();
    const sceneRes = await engine.createScene('A');
    const sceneId = sceneRes.data as string;
    await engine.activateScene(sceneId);
    expect(state.activeSceneId).toBe(sceneId);

    await engine.deleteScene(sceneId);
    expect(state.activeSceneId).toBeNull();
    expect(state.scenes.has(sceneId)).toBe(false);
  });
});

describe('createMockEngine — tracks', () => {
  it('createTrack + setTrackMute/Volume/Pan flow works', async () => {
    const { engine } = createMockEngine();
    const r = await engine.createTrack('Bass');
    const id = r.data as string;

    await engine.setTrackMute(id, true);
    await engine.setTrackVolume(id, 0.5);
    await engine.setTrackPan(id, -0.25);

    const info = await engine.getTrackInfo(id);
    expect(info.ok).toBe(true);
    expect(info.data).toMatchObject({ name: 'Bass', muted: true, volume: 0.5, pan: -0.25 });
  });

  it('setTrackName / setTrackSolo round-trip', async () => {
    const { engine } = createMockEngine();
    const r = await engine.createTrack('A');
    const id = r.data as string;
    await engine.setTrackName(id, 'B');
    await engine.setTrackSolo(id, true);
    const info = await engine.getTrackInfo(id);
    expect(info.data).toMatchObject({ name: 'B', solo: true });
  });

  it('deleteTrack also removes scene memberships + midi clips', async () => {
    const { state, engine } = createMockEngine();
    const sceneRes = await engine.createScene('A');
    const sceneId = sceneRes.data as string;
    const trackRes = await engine.createTrack('Bass');
    const trackId = trackRes.data as string;
    await engine.addTrackToScene(trackId, sceneId);
    await engine.createMidiClip(trackId, []);

    await engine.deleteTrack(trackId);

    expect(state.tracks.has(trackId)).toBe(false);
    expect(state.sceneTracks.get(sceneId)).toEqual([]);
    expect(state.midiClips.has(trackId)).toBe(false);
  });

  it('returns a not-found error for unknown track ids', async () => {
    const { engine } = createMockEngine();
    const r = await engine.setTrackMute('does-not-exist', true);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Track not found');
  });
});

describe('createMockEngine — midi clips', () => {
  it('createMidiClip stores notes; clearMidiClips wipes them', async () => {
    const { state, engine } = createMockEngine();
    const tr = await engine.createTrack('Bass');
    const trackId = tr.data as string;
    const notes = [{ pitch: 60, start: 0, len: 1, velocity: 100 }];

    await engine.createMidiClip(trackId, notes);
    await engine.createMidiClip(trackId, notes);
    expect(state.midiClips.get(trackId)).toHaveLength(2);

    const cleared = await engine.clearMidiClips(trackId);
    expect(cleared.data).toBe(2);
    expect(state.midiClips.get(trackId)).toEqual([]);
  });
});

describe('createMockEngine — transport + render', () => {
  it('transport bpm round-trips through setBPM/getBPM', async () => {
    const { engine } = createMockEngine();
    await engine.transportSetBPM(140);
    const r = await engine.transportGetBPM();
    expect(r.data).toBe(140);
  });

  it('sceneRenderOnly returns a deterministic mock path for known scenes', async () => {
    const { engine } = createMockEngine();
    const r = await engine.createScene('S');
    const sceneId = r.data as string;
    const render = await engine.sceneRenderOnly(sceneId);
    expect(render.ok).toBe(true);
    expect((render.data as { path: string }).path).toContain(sceneId);
  });

  it('sceneRenderOnly errors on unknown scene', async () => {
    const { engine } = createMockEngine();
    const render = await engine.sceneRenderOnly('nope');
    expect(render.ok).toBe(false);
  });
});

describe('Proxy fallback', () => {
  it('unmodelled methods return { ok: true, data: null } so unmocked calls do not crash', async () => {
    const { engine } = createMockEngine();
    // None of these are pre-modelled — Proxy fallback handles them.
    const r1 = await (engine as Record<string, unknown> as { someUnknownMethod: () => Promise<unknown> }).someUnknownMethod();
    expect(r1).toEqual({ ok: true, data: null });
    const r2 = await (engine as Record<string, unknown> as { yetAnother: () => Promise<unknown> }).yetAnother();
    expect(r2).toEqual({ ok: true, data: null });
  });
});

describe('setSharedEngineOverride hook', () => {
  it('stores the override; getEngineOverride() returns the same instance', () => {
    expect(hasSharedEngineOverride()).toBe(false);
    const { engine } = createMockEngine();
    setSharedEngineOverride(engine as unknown as Parameters<typeof setSharedEngineOverride>[0]);
    expect(hasSharedEngineOverride()).toBe(true);
    expect(getEngineOverride()).toBe(engine);
  });

  it('clearing the override (setSharedEngineOverride(null)) resets the hook', () => {
    const { engine } = createMockEngine();
    setSharedEngineOverride(engine as unknown as Parameters<typeof setSharedEngineOverride>[0]);
    setSharedEngineOverride(null);
    expect(hasSharedEngineOverride()).toBe(false);
    expect(getEngineOverride()).toBeNull();
  });
});
