/** The Arranger's waveforms on Web: which layers get one, when it is made again, and the desktop's reply shape. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { asArrangementId, seedDoc } from '@signalsandsorcery/arranger-contract';
import type { ArrangementStemPeaks, ArrangementStemsStatusEvent } from '../../../shared/types/arrangement-editor.types';
import { catalogOf } from '../browserArrangement';
import { LanePeaksCache } from '../browserLanePeaks';
import { getBrowserPluginStateStore } from '../browserPluginState';
import { loadProjectState, type BrowserProjectState } from '../browserProjectPersistence';
import { loadBrowserShim } from './loadBrowserShim';

const SYNTH = '@signalsandsorcery/synth-generator';
interface ShimApi {
  pluginHost: { invoke(plugin: string, method: string, args?: unknown[]): Promise<unknown> };
  arrangement: {
    getPeaks(req?: object): Promise<{ ok: boolean; data?: unknown }>;
    on(channel: string, heard: (event: ArrangementStemsStatusEvent) => void): () => void;
  };
}
const notes = (pitch: number) => ({ notes: [{ pitch, startBeat: 0, durationBeats: 1, velocity: 100 }] });

async function song() {
  const api = loadBrowserShim<ShimApi>();
  const make = async (name: string, pitch?: number): Promise<string> => {
    const { id } = await api.pluginHost.invoke(SYNTH, 'createTrack', [{ name }]) as { id: string };
    if (pitch) await api.pluginHost.invoke(SYNTH, 'writeMidiClip', [id, notes(pitch)]);
    return id;
  };
  const lead = await make('Lead', 60);
  const bass = await make('Bass', 36);
  const empty = await make('Empty');
  const key = Object.keys(localStorage).find((k) => localStorage.getItem(k)?.includes('"scenes"') && localStorage.getItem(k)?.includes('"projectId"'))!;
  const { projectId } = JSON.parse(localStorage.getItem(key)!) as { projectId: string };
  const state = loadProjectState(projectId);
  const project: BrowserProjectState = { ...state, arrangement: seedDoc(catalogOf(state), null, { projectId, arrangementId: asArrangementId('a') }) };
  return { api, project, lead, bass, empty };
}

/** A sound of 4096 frames whose right channel holds one value. */
const sound = (value: number): AudioBuffer => {
  const channels = [new Float32Array(4096), new Float32Array(4096)];
  channels[1][70] = value;
  return { length: 4096, numberOfChannels: 2, getChannelData: (c: number) => channels[c] } as unknown as AudioBuffer;
};
const yes = (): boolean => true;

beforeEach(() => {
  getBrowserPluginStateStore().clearTracksAndSceneData();
  globalThis.structuredClone ??= <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
});

describe('the waveforms of the lanes on Web', () => {
  it('come for each layer that has notes, down to 64 frames a peak, and to 16 when asked', async () => {
    const { project, lead, bass } = await song();
    const lanes = new LanePeaksCache(async () => sound(0.5));
    const { tracks } = await lanes.answer(project, 120, {}, yes);
    expect(Object.keys(tracks).sort()).toEqual([lead, bass].sort());
    const drawn = tracks[lead] as ArrangementStemPeaks;
    expect([drawn.loopFrames, drawn.sampleRate]).toEqual([4096, 48_000]);
    expect(drawn.levels.map((level) => level.samplesPerPeak)).toEqual([64, 256, 1024, 4096]);
    expect(Array.from(drawn.levels[0].max.slice(0, 3))).toEqual([0, 0.5, 0]);
    const fine = (await lanes.answer(project, 120, { fine: true, trackIds: [lead], have: { [lead]: drawn.key } }, yes)).tracks;
    expect(Object.keys(fine)).toEqual([lead]);
    expect((fine[lead] as ArrangementStemPeaks).levels[0].samplesPerPeak).toBe(16);
  });

  it('are made once, and again only for the layer whose notes or tempo changed', async () => {
    const { api, project, lead, bass } = await song();
    const made: string[] = [];
    const lanes = new LanePeaksCache(async (track) => { made.push(track.id); return sound(0.5); });
    const have = Object.fromEntries(Object.entries((await lanes.answer(project, 120, {}, yes)).tracks).map(([id, { key }]) => [id, key]));
    expect(made).toHaveLength(2);
    expect((await lanes.answer(project, 120, { have }, yes)).tracks).toEqual({ [lead]: { key: have[lead], same: true }, [bass]: { key: have[bass], same: true } });
    // A fader is heard on top of the waveform and is not in it.
    await api.pluginHost.invoke(SYNTH, 'setTrackVolume', [lead, 0.1]);
    await lanes.answer(project, 120, { have }, yes);
    expect(getBrowserPluginStateStore().listAllTracks().find((track) => track.id === lead)?.volume).toBe(0.1);
    expect(made).toHaveLength(2);
    await api.pluginHost.invoke(SYNTH, 'writeMidiClip', [lead, notes(72)]);
    const { tracks } = await lanes.answer(project, 120, { have }, yes);
    expect(made.slice(2)).toEqual([lead]);
    expect(tracks[bass]).toEqual({ key: have[bass], same: true });
    expect(tracks[lead]).toHaveProperty('levels');
    await lanes.answer(project, 90, { have }, yes);
    expect(made).toHaveLength(5);
  });

  it('are those of the notes as they are when it is made, and Undo brings the old ones back', async () => {
    const { api, project, lead } = await song();
    const now = (): string => JSON.stringify(getBrowserPluginStateStore().get(SYNTH, `track:${lead}:midi`, getBrowserPluginStateStore().listAllTracks()[0].sceneId));
    const old = now();
    const lanes = new LanePeaksCache(async () => sound(now() === old ? 0.5 : 0.25));
    const drawn = async (asked = lanes.answer(project, 120, { trackIds: [lead] }, yes)) => ((await asked).tracks[lead] as ArrangementStemPeaks).levels[0].max[1];
    const asked = lanes.answer(project, 120, { trackIds: [lead] }, yes);
    await Promise.resolve();
    await api.pluginHost.invoke(SYNTH, 'writeMidiClip', [lead, notes(72)]);
    expect(await drawn(asked)).toBe(0.25);
    await api.pluginHost.invoke(SYNTH, 'writeMidiClip', [lead, notes(60)]);
    expect(await drawn()).toBe(0.5);
  });

  it('are made at the rate the song plays at, so that Play finds them made', async () => {
    const { project, lead } = await song();
    const made = jest.fn(async () => sound(0.5));
    const lanes = new LanePeaksCache(made, () => 44_100);
    const { tracks } = await lanes.answer(project, 120, { trackIds: [lead] }, yes);
    expect(made).toHaveBeenCalledWith(expect.objectContaining({ id: lead }), expect.anything(), 120, 44_100);
    expect(tracks[lead]).toHaveProperty('sampleRate', 44_100);
  });

  it('come for a sample or a recording too, by its file', async () => {
    const { project, bass } = await song();
    const store = getBrowserPluginStateStore();
    const track = { ...store.listAllTracks().find(({ id }) => id === bass)!, contentType: 'sample' as const, meta: { sample: { id: 'kick' } } as Record<string, unknown> };
    const all = jest.spyOn(store, 'listAllTracks').mockReturnValue([track]);
    const made = jest.fn(async () => sound(0.25));
    const lanes = new LanePeaksCache(made);
    expect((await lanes.answer(project, 120, { trackIds: [bass] }, yes)).tracks[bass]).toHaveProperty('levels');
    track.meta = { audio: { storage: 'opfs', sha256: 'a'.repeat(64), rate: 48_000, frames: 10 } };
    await lanes.answer(project, 120, { trackIds: [bass] }, yes);
    expect(made).toHaveBeenCalledTimes(2);
    track.meta = {};
    expect((await lanes.answer(project, 120, { trackIds: [bass] }, yes)).tracks).toEqual({});
    all.mockRestore();
  });

  it('leave out a scene the arrangement does not play and a sound that cannot be made', async () => {
    const { project, lead, bass } = await song();
    const said = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const lanes = new LanePeaksCache(async (track) => { if (track.id === lead) throw Error('no sampler'); return sound(0.5); });
    expect(Object.keys((await lanes.answer(project, 120, {}, yes)).tracks)).toEqual([bass]);
    said.mockRestore();
    const doc = project.arrangement!;
    expect((await lanes.answer({ ...project, arrangement: { ...doc, variants: {} } }, 120, {}, yes)).tracks).toEqual({});
    expect((await lanes.answer({ ...project, arrangement: undefined }, 120, {}, yes)).tracks).toEqual({});
  });

  it('two questions at once make each sound once, and an answer no longer wanted stops', async () => {
    const { project } = await song();
    const made = jest.fn(async () => sound(0.5));
    const lanes = new LanePeaksCache(made);
    await Promise.all([lanes.answer(project, 120, {}, yes), lanes.answer(project, 120, {}, yes)]);
    expect(made).toHaveBeenCalledTimes(2);
    lanes.clear();
    let wanted = true;
    made.mockImplementation(async () => { wanted = false; return sound(0.5); });
    await lanes.answer(project, 120, {}, () => wanted);
    expect(made).toHaveBeenCalledTimes(3);
  });

  it('are asked for again after each saved edit, and answered by the page itself', async () => {
    const { api, lead } = await song();
    expect(await api.arrangement.getPeaks()).toEqual({ ok: true, data: { tracks: {} } });
    const heard = jest.fn();
    const off = api.arrangement.on('arrangement:stems-status', heard);
    await api.pluginHost.invoke(SYNTH, 'writeMidiClip', [lead, notes(64)]);
    expect(heard).toHaveBeenCalled();
    off();
  });
});
