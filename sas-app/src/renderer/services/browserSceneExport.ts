/**
 * A scene as a WAV file on Web. The rules are Desktop's (the Core's `scene.renderOnly`, main/services/core-scene-export.ts):
 * - the scene's own bars, once, from silence: the loop markers are not read and no tail is added;
 * - every track and panel, muted or not, with its effects, curves, ducking and Motion; of alternatives, the first unmuted;
 * - the master's effects and volume are left out;
 * - brought to -14 dB (RMS) and held under -0.3 dB, then the scene's own level on top; 24-bit stereo.
 */
import { buildWav, decodeSamples, encodeSamples, parseWavHeader } from '../../shared/audio/loop-wav';
import { toAnimations } from '../../shared/audio/animations';
import { lanePlaces, toVolumeLane } from '../../shared/sasplay/volume-lane';
import { safeEngineBpm } from '../../shared/utils/bpm-clamp';
import { clampSceneBars } from '../../shared/utils/bars-clamp';
import { dbToLinear } from '../../shared/utils/db-linear';
import { toErrorMessage } from '../../shared/utils/error-message';
import { sanitizeFileBaseName } from '../../shared/utils/sanitize-text';
import { barsToQn, barsToSeconds, formatMeter, tryParseTimeSignature } from '../../shared/utils/time-signature';
import { sliderToGain } from '../../shared/utils/volume-conversion';
import { createCoreFader, setCoreFader } from './browserCoreFader';
import { placed } from './browserFreezePlayback';
import { renderTrackStem, stemInputs } from './browserFreezeRender';
import { BrowserMixer, toSceneLevelDb } from './browserMixer';
import { toPanelFxChain } from './browserPanelFx';
import type { BrowserPluginTrack } from './browserPluginState';
import type { BrowserSceneRecord } from './browserProjectPersistence';
import { readTrackAudio, trackAudioOf } from './browserSamples';
import { sceneShapes } from './browserSceneMix';

const RATE = 48000;
/** The Core measures its level over blocks of this many frames. */
const BLOCK = 2048;
const TARGET_DB = -14;
const CEILING_DB = -0.3;

/** The tracks a file holds: of each group of alternatives, the first that is not muted (the first of all when every one is). */
export function exportedTracks<T extends Pick<BrowserPluginTrack, 'muted' | 'altGroupId' | 'altGroupOrder'>>(tracks: readonly T[]): T[] {
  return tracks.filter((track) => {
    const group = track.altGroupId ? tracks.filter((t) => t.altGroupId === track.altGroupId) : [];
    if (group.length < 2) return true;
    const open = group.filter((t) => !t.muted);
    const eligible = open.length > 0 ? open : group;
    const first = Math.min(...eligible.map((t) => t.altGroupOrder ?? 0));
    return eligible.includes(track) && (track.altGroupOrder ?? 0) === first;
  });
}

/** The file's bytes: the Core's level, its ceiling, then the scene's level. */
export function sceneWav(left: Float32Array, right: Float32Array, levelDb: number, sampleRate = RATE): Uint8Array {
  const levels: number[] = [];
  for (let from = 0; from < left.length; from += BLOCK) {
    for (const channel of [left, right]) {
      const block = channel.subarray(from, from + BLOCK);
      levels.push(Math.sqrt(block.reduce((sum, x) => sum + x * x, 0) / block.length));
    }
  }
  const rms = levels.reduce((sum, x) => sum + x, 0) / Math.max(1, levels.length);
  const gain = Math.min(100, dbToLinear(TARGET_DB) / (rms + 2 / 32768));
  const ceiling = dbToLinear(CEILING_DB);
  const level = dbToLinear(levelDb);
  const samples = new Float64Array(left.length * 2);
  for (let i = 0; i < left.length; i += 1) {
    [left[i], right[i]].forEach((x, c) => {
      if (!Number.isFinite(x)) throw Error('The sound could not be worked out.');
      samples[i * 2 + c] = Math.min(ceiling, Math.max(-ceiling, x * gain)) * level;
    });
  }
  const fmt = { audioFormat: 1, channels: 2, sampleRate, byteRate: sampleRate * 6, blockAlign: 6, bitsPerSample: 24, dataStart: 44, dataSize: samples.length * 3, fmtChunkSize: 16 };
  return buildWav(fmt, encodeSamples(samples, fmt));
}

/** What the finished file is: read from its bytes, not from the plan. Levels in dB of full scale. */
function measured(wav: Uint8Array): { durationSeconds: number; fileSizeBytes: number; sampleRate: number; bitDepth: number; rmsDb: number; peakDb: number } {
  const fmt = parseWavHeader(wav);
  const samples = decodeSamples(wav.subarray(fmt.dataStart, fmt.dataStart + fmt.dataSize), fmt);
  let sum = 0;
  let peak = 0;
  for (const x of samples) {
    sum += x * x;
    peak = Math.max(peak, Math.abs(x));
  }
  const db = (x: number): number => Math.round(200 * Math.log10(Math.max(x, 1e-6))) / 10;
  return {
    durationSeconds: samples.length / fmt.channels / fmt.sampleRate, fileSizeBytes: wav.byteLength, sampleRate: fmt.sampleRate,
    bitDepth: fmt.bitsPerSample, rmsDb: db(Math.sqrt(sum / Math.max(1, samples.length))), peakDb: db(peak),
  };
}

/** One track could not be made: a file without it would look whole. */
class TrackNotMade extends Error {
  constructor(readonly track: { id: string; name: string }, reason: string) { super(`${track.name || 'A track'}: ${reason}`); }
}

/** The whole scene, mixed by the same nodes as in Compose. */
export async function renderScene(scene: BrowserSceneRecord, tracks: readonly BrowserPluginTrack[], bpm: number): Promise<[Float32Array, Float32Array]> {
  const barQn = barsToQn(1, scene.timeSignature);
  const bars = clampSceneBars(scene.bars);
  const frames = Math.round(barsToSeconds(bars, bpm, scene.timeSignature) * RATE);
  const decoder = new OfflineAudioContext(2, 1, RATE);
  const layers: Array<{ track: BrowserPluginTrack; sound: AudioBuffer }> = [];
  for (const track of tracks) {
    try {
      const audio = trackAudioOf(track.meta);
      if (track.contentType !== 'midi') {
        if (!audio && !track.meta?.sample) continue;
        const sound = await decoder.decodeAudioData(await readTrackAudio(audio ?? null));
        layers.push({ track, sound: placed(decoder, sound, frames, Math.round(((audio?.offset ?? 0) / (audio?.rate ?? RATE)) * RATE)) });
      } else if (stemInputs(track).midiNotes?.length) {
        layers.push({ track, sound: await renderTrackStem(track, scene, bpm, RATE) });
      }
    } catch (error: unknown) {
      throw new TrackNotMade({ id: track.id, name: track.name }, toErrorMessage(error));
    }
  }
  if (layers.length === 0) throw Error('This scene has nothing to hear yet.');

  const mixer = new BrowserMixer();
  // The effects hold the sound back a little: that much more is made, and cut from the start.
  const wait = Math.ceil(RATE / 10);
  const ctx = new OfflineAudioContext(2, frames + wait, RATE);
  try {
    mixer.attach(ctx, ctx.destination);
    mixer.build(() => {
      mixer.setBuses(scene.panelBuses);
      mixer.setTrackFx(new Map(layers.map(({ track }) => [track.id, { pluginId: track.pluginId, fx: toPanelFxChain(track.meta?.fx) }])));
      const shapes = sceneShapes(new Map(tracks.map((track) => {
        const drawn = lanePlaces(toVolumeLane(track.meta?.volumeLane));
        return [track.id, { ...stemInputs(track), ...(drawn.length > 0 ? { lane: drawn } : {}) }];
      })), mixer.busStates(), toAnimations(scene.animations), { barQn, sceneQn: bars * barQn, bpm });
      mixer.setShapes(shapes.panels);
      mixer.setLanes(shapes.tracks);
      mixer.setClock({ parts: [{ frame: 0, qn: 0, bpm }], window: null });
      for (const { track, sound } of layers) {
        const insert = mixer.trackInsert(track.id, 'live');
        const input = mixer.trackInput(track.id, track.pluginId);
        if (!insert || !input) throw Error('The mix could not be made.');
        const fader = createCoreFader(ctx);
        // With a volume curve, the curve is the fader.
        setCoreFader(ctx, fader, shapes.tracks.get(track.id)?.lane ? 1 : sliderToGain(track.volume), track.pan, true, true);
        const source = ctx.createBufferSource();
        source.buffer = sound;
        source.connect(insert.input);
        insert.routeTo(fader.input);
        fader.output.connect(input);
        source.start(0);
      }
    });
    if (!(await mixer.shapesReady())) throw Error('The ducking and curves could not be loaded. Try again.');
    const late = Math.round(mixer.latency() * RATE);
    if (late > wait) throw Error('The effects hold the sound back too long.');
    const made = await ctx.startRendering();
    return [made.getChannelData(0).slice(late, late + frames), made.getChannelData(1).slice(late, late + frames)];
  } finally {
    mixer.dispose();
  }
}

export type SceneExportReply =
  | { success: true; filePath: string; file: ReturnType<typeof measured> & { loopBars: number; timeSignature: string; levelDb: number } }
  | { success: false; error: string; track?: { id: string; name: string } };
export interface SceneExportHost {
  /** Every edit made so far is saved. */
  settled(): Promise<void>;
  read(sceneId: string): { scene: BrowserSceneRecord; tracks: BrowserPluginTrack[]; bpm: number | undefined } | null;
}

/** Export, for the Scenes list's button and for an agent (browserExportTool.ts): the file goes where the browser puts downloads. */
export async function exportSceneFile(host: SceneExportHost, params: { sceneId: string; defaultFilename?: string; excludeTrackIds?: readonly string[] }): Promise<SceneExportReply> {
  try {
    await host.settled();
    const found = host.read(params.sceneId);
    if (!found) throw Error('Scene not found.');
    if (found.tracks.length === 0) throw Error('This scene has no tracks.');
    const out = params.excludeTrackIds ?? [];
    const unknown = out.filter((id) => !found.tracks.some((track) => track.id === id));
    if (unknown.length > 0) throw Error(`Not a track of this scene: ${unknown.join(', ')}.`);
    const kept = found.tracks.filter(({ id }) => !out.includes(id));
    if (kept.length === 0) throw Error('Every track is left out: at least one must remain.');
    const [left, right] = await renderScene(found.scene, exportedTracks(kept), safeEngineBpm(found.bpm));
    const levelDb = toSceneLevelDb(found.scene.levelDb);
    const wav = sceneWav(left, right, levelDb);
    const file = {
      ...measured(wav), loopBars: clampSceneBars(found.scene.bars), levelDb,
      timeSignature: formatMeter(tryParseTimeSignature(found.scene.timeSignature) ?? { num: 4, den: 4 }),
    };
    const name = `${sanitizeFileBaseName(params.defaultFilename, 'scene', '_')}.wav`;
    const url = URL.createObjectURL(new Blob([wav as BlobPart], { type: 'audio/wav' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return { success: true, filePath: name, file };
  } catch (error: unknown) {
    return { success: false, error: toErrorMessage(error), ...(error instanceof TrackNotMade ? { track: error.track } : {}) };
  }
}
