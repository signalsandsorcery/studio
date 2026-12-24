/** Web: the arrangement's line is told how long the sound takes to the speaker, through the real shim. The player is a stand-in. */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { asArrangementId, asSceneId, seedDoc } from '@signalsandsorcery/arranger-contract';
import type { ArrangementPlaybackEventPayload, ArrangementViewState } from '../../../shared/types/arrangement-editor.types';
import { catalogOf } from '../browserArrangement';
import { BrowserAudioEngine } from '../browserAudioEngine';
import { loadProjectState, saveProjectState } from '../browserProjectPersistence';
import { loadBrowserShim } from './loadBrowserShim';

let position = 1;
const setLevels = jest.fn();
jest.mock('../browserArrangementPlayback', () => ({
  playArrangement: async () => ({
    position: () => position, levels: () => ({ positionSeconds: position, master: { leftDb: 0, rightDb: 0 }, tracks: {}, buses: {} }),
    setLevels: () => setLevels(), sceneLevels() {}, stop() {}, end() {}, over: () => true,
  }),
}));

interface ShimApi {
  arrangement: {
    getView(): Promise<{ data: ArrangementViewState }>;
    play(from?: number): Promise<{ ok: boolean }>;
    setLevelStreaming(on: boolean): Promise<unknown>;
    on(channel: string, callback: (event: ArrangementPlaybackEventPayload) => void): () => void;
  };
  pluginHost: { invoke(plugin: string, method: string, args?: unknown[]): Promise<unknown> };
}

afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('Web: the line and the speaker', () => {
  it('is told when the sound begins, with the delay, again when the output changes, and in the view', async () => {
    const speaker = { outputLatency: 0, baseLatency: 0.01 };
    jest.spyOn(BrowserAudioEngine.prototype, 'contextNow').mockReturnValue(speaker as unknown as AudioContext);
    const api = loadBrowserShim<ShimApi>();
    await api.pluginHost.invoke('@signalsandsorcery/synth-generator', 'createTrack', [{ name: 'T' }]);
    const { projectId } = (await api.arrangement.getView()).data;
    const state = loadProjectState(projectId);
    const [scene] = Object.keys(state.scenes);
    state.arrangement = seedDoc(catalogOf(state), [asSceneId(scene)], { arrangementId: asArrangementId('a1'), projectId, name: 'Song' } as Parameters<typeof seedDoc>[2]);
    saveProjectState(state);
    const told: unknown[] = [];
    api.arrangement.on('arrangement:playback-event', (event) => { if (event.type === 'latency' || event.type === 'advancing') told.push(event); });
    await api.arrangement.setLevelStreaming(true);
    jest.useFakeTimers();

    expect(await api.arrangement.play(0)).toMatchObject({ ok: true });
    // A fader or an effect may have been turned after the song was read, before there was a player to tell.
    expect(setLevels).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(50);
    expect(told).not.toContainEqual(expect.objectContaining({ type: 'advancing' })); // it plays, but nothing has sounded yet
    position = 1.004;
    jest.advanceTimersByTime(50);
    expect(told.splice(0).at(-1)).toEqual({ type: 'advancing', startSeconds: 0, positionSeconds: 1.004, latencySeconds: 0.01 }); // what the browser knows before sound has run
    speaker.outputLatency = 0.2; // measured now: wireless headphones
    jest.advanceTimersByTime(200);
    speaker.outputLatency = 0.202; // it wavers
    jest.advanceTimersByTime(200);
    expect(told).toEqual([{ type: 'latency', latencySeconds: 0.2 }]);
    expect((await api.arrangement.getView()).data.latencySeconds).toBe(0.202);
  });
});
