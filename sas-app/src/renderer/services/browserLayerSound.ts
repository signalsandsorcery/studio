/** One track's dry sound over its scene's loop, whatever it plays: notes, a sample or a recording. */
import { barsToSeconds } from '../../shared/utils/time-signature';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { toErrorMessage } from '../../shared/utils/error-message';
import { placed } from './browserFreezePlayback';
import { renderRinging, stemInputs, type RingingSound } from './browserFreezeRender';
import type { BrowserPluginTrack } from './browserPluginState';
import type { BrowserSceneRecord } from './browserProjectPersistence';
import { readTrackAudio, trackAudioOf } from './browserSamples';
import type { Wanted } from './browserTrackRender';

/** One track could not be made: a song without it would sound whole. */
export class TrackNotMade extends Error {
  constructor(readonly track: { id: string; name: string }, reason: string) { super(`${track.name || 'A track'}: ${reason}`); }
}

/** All that a layer's sound is made from, or null for a track that has nothing to play. */
export function layerSource(track: BrowserPluginTrack): unknown {
  if (track.contentType !== 'midi') return trackAudioOf(track.meta) ?? track.meta?.sample ?? null;
  const input = stemInputs(track);
  return input.midiNotes?.length ? input : null;
}

/** The sound before its fader and effects: the scene's loop, and what its last notes still sound after it. Null: nothing to play. */
export async function renderLayer(track: BrowserPluginTrack, scene: BrowserSceneRecord, bpm: number, rate: number, ringSeconds?: number, wanted?: Wanted): Promise<RingingSound | null> {
  if (layerSource(track) === null) return null;
  try {
    if (track.contentType === 'midi') return await renderRinging(track, scene, bpm, rate, undefined, ringSeconds, wanted);
    const audio = trackAudioOf(track.meta);
    const decoder = new OfflineAudioContext(2, 1, rate);
    const sound = await decoder.decodeAudioData(await readTrackAudio(audio ?? null));
    const frames = Math.round(barsToSeconds(clampSceneBars(scene.bars), bpm, scene.timeSignature) * rate);
    return { loop: placed(decoder, sound, frames, Math.round(((audio?.offset ?? 0) / (audio?.rate ?? rate)) * rate)) };
  } catch (error: unknown) {
    wanted?.signal.throwIfAborted();
    throw new TrackNotMade({ id: track.id, name: track.name }, toErrorMessage(error));
  }
}

/** By track and rate: a song that is exported at another rate leaves what plays alone. */
const slot = (track: BrowserPluginTrack, rate: number): string => `${rate} ${track.id}`;
/** The layers made last, so that a jump in the song, or Play again, does not make them again. 25 layers of ten seconds. */
const KEEP_BYTES = 96 * 1024 * 1024;
const kept = new Map<string, { from: string; sound: RingingSound; bytes: number }>();
/** What the song that plays still holds, beyond that limit: after a change of one track the others are not made again. */
const inUse = new Map<string, { from: string; sound: WeakRef<RingingSound> }>();

/** As renderLayer, from the layers made last when nothing it is made from has changed. */
export async function keptLayer(track: BrowserPluginTrack, scene: BrowserSceneRecord, bpm: number, rate: number, render = renderLayer, wanted?: Wanted): Promise<RingingSound | null> {
  const from = JSON.stringify([layerSource(track), scene.bars, scene.timeSignature, bpm, rate]);
  const key = slot(track, rate);
  const had = kept.get(key);
  kept.delete(key);
  if (had?.from === from) {
    kept.set(key, had);
    return had.sound;
  }
  const other = inUse.get(key);
  const held = other?.from === from ? other.sound.deref() : undefined;
  if (held) return held;
  const sound = await render(track, scene, bpm, rate, undefined, wanted);
  if (!sound) return null;
  inUse.set(key, { from, sound: new WeakRef(sound) });
  kept.set(key, { from, sound, bytes: [sound.loop, sound.ring].reduce((sum, one) => sum + (one ? one.length * one.numberOfChannels * 4 : 0), 0) });
  let bytes = [...kept.values()].reduce((sum, one) => sum + one.bytes, 0);
  for (const [id, one] of kept) {
    if (bytes <= KEEP_BYTES || id === key) break;
    kept.delete(id);
    bytes -= one.bytes;
  }
  return sound;
}
