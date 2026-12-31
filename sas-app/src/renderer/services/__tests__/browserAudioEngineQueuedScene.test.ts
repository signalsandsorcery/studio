/** The scene that waits for the end of the loop is prepared again whenever something in it changes. */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { BrowserAudioEngine } from '../browserAudioEngine';

const PLUGIN = '@signalsandsorcery/synth-generator';
const track = (id: string, sceneId: string, more: object = {}) => ({ id, sceneId, pluginId: PLUGIN, name: id, muted: false, soloed: false, ...more });
const midiNotes = [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 }];
type Waiting = { targetSceneId: string; levelDb?: number; tracks: Map<string, { muted: boolean; solo: boolean; midiNotes?: unknown[] }> };
type Inside = { playing: boolean; queuedHandoverSpec: Waiting | null; tracks: Map<string, unknown> };

let all: ReturnType<typeof track>[];
let song: { projectId: string; activeSceneId: string; scenes: Record<string, { id: string; bars: number; levelDb?: number }> };
let engine: BrowserAudioEngine;
const inside = (): Inside => engine as unknown as Inside;
const waiting = (): Waiting => inside().queuedHandoverSpec!;
const sync = (): void => engine.syncTracks(all as never);

beforeEach(() => {
  all = [track('one', 'a'), track('two', 'b')];
  song = { projectId: 'p', activeSceneId: 'a', scenes: { a: { id: 'a', bars: 4 }, b: { id: 'b', bars: 4 } } };
  engine = new BrowserAudioEngine();
  engine.bindSceneSnapshot(() => song as never);
  engine.attachPluginStateStore({ listAllTracks: () => all, listSceneTracks: (scene: string) => all.filter((t) => t.sceneId === scene), get: () => undefined } as never);
  sync();
  inside().playing = true;
  engine.warmQueuedScene({ ...song, activeSceneId: 'b' } as never, all as never);
});

describe('a scene that waits', () => {
  it('begins with the notes and tracks it got after it was chosen', () => {
    expect(waiting().tracks.get('two')?.midiNotes).toBeUndefined();
    all = [all[0]!, track('two', 'b', { midiNotes }), track('three', 'b', { midiNotes })];
    sync();
    expect(waiting().targetSceneId).toBe('b');
    expect([...waiting().tracks.keys()]).toEqual(['two', 'three']);
    expect(waiting().tracks.get('two')?.midiNotes).toHaveLength(1);
  });

  it('takes a solo of its own track, and the scene that sounds does not', () => {
    all = [all[0]!, track('two', 'b', { soloed: true })];
    engine.setTrackSolo('two', true);
    expect(waiting().tracks.get('two')?.solo).toBe(true);
    expect([...inside().tracks.keys()]).toEqual(['one']);
  });

  it('takes its level, and is not brought back once nothing waits', () => {
    song.scenes.b!.levelDb = -6;
    engine.refreshQueuedScene();
    expect(waiting().levelDb).toBe(-6);
    engine.clearQueuedWarm();
    sync();
    expect(inside().queuedHandoverSpec).toBeNull();
  });
});
