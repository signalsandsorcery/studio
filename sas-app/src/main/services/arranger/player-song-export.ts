/**
 * The arrangement as one file for the song player (.sasplay): the printed mix, as loud as a streaming master, written by the
 * same writer as a song that the Web publishes (shared/sasplay/player-song.ts), with its limits and its words.
 *
 * A transition stands where one scene goes over into the next, so the next one begins without what rang on from before. The
 * mix has that in it: for such a song the engine renders each scene alone, and they are put together here.
 */
import * as fs from 'fs';
import { fitPieces, pieceName, writePlayerSong, type MeasureScenes, type SceneCharacter, type SongBridges, type SongPiece } from '../../../shared/sasplay/player-song';
import { clearAway } from '../clear-away';
import { failure, lastJsonLine, runAudioTool, type AudioToolCommand } from './audio-tool-master';
import { MASTER_PRESETS } from './arrangement-export-plan';
import { frameOfQn, STEMPACK_RATE as RATE, type StempackTimelineInput } from './stempack-export';
import { CHUNK_FRAMES, openWav, WavReader } from './wav-stream';
import type { SongVisualObjects } from '../../../shared/sasplay/song-visuals';
import { buildWav } from '../../../shared/audio/loop-wav';

/** How long the writer works before it says how far it is and hears of a stop. */
const STRETCH_MS = 100;

/** Each scene alone: files of the same length and rate that add up to the mix, each with its linear gain (1 when left out). */
export interface SceneMixes {
  files: { sceneId: string; wav: string; gain?: number }[];
  /** Where the song begins anew, in frames at 48 kHz: each is the start of a section. */
  cuts: number[];
}

export interface SongSoundInput {
  /** The arrangement's mix, a WAV at any rate. */
  mixWav?: string;
  /** Instead of the mix. */
  scenes?: SceneMixes;
  timeline: StempackTimelineInput;
  /** Other files are made beside this one, and taken away again. */
  file: string;
  resample(input: string, output: string, rate: number, signal?: AbortSignal): Promise<void>;
  /** Writes `output` as a 32-bit float WAV with this loudness. */
  master(input: string, output: string, targetLufs: number, ceilingDbtp: number, signal?: AbortSignal): Promise<void>;
  signal?: AbortSignal;
  onProgress?(share: number, what: string): void;
}

export interface PlayerSongInput extends SongSoundInput {
  /** The scenes' names by id. */
  sceneNames: ReadonlyMap<string, string>;
  /** The transition of each way from a scene to another that has one. */
  bridges?: SongBridges;
  /** The song's own pictures, by the ids the writer gives its pieces. Without them the file is what it was. */
  visuals?: SongVisualObjects | null;
}

export interface PlayerSongReport { path: string; bytes: number; scenes: number; frames: number; large: boolean; pictures?: 'written' | 'refitted' }

/** The sections as the player's scenes, and where the last bar ends. The pickup bars are the first section's. */
export function piecesOf({ bpm, pickupBars, sections }: StempackTimelineInput, sceneNames: ReadonlyMap<string, string>): { pieces: SongPiece[]; frames: number } {
  let qn = 0;
  const pieces = sections.filter(({ lengthBars }) => lengthBars > 0).map(({ label, sceneId, lengthBars, meter }, index): SongPiece => {
    const bar = (meter.num * 4) / meter.den;
    const start = frameOfQn(qn, bpm);
    qn += (lengthBars + (index ? 0 : Math.max(0, Math.floor(pickupBars)))) * bar;
    return { name: pieceName(label, sceneNames.get(sceneId ?? '') ?? ''), enter: sceneId ?? undefined, leave: sceneId ?? undefined, start, end: frameOfQn(qn, bpm), bar: (bar * 60 * RATE) / bpm, meter: { num: meter.num, den: meter.den } };
  });
  return { pieces, frames: frameOfQn(qn, bpm) };
}

/** Throws the writer's own words for a song that the player can't take: asked before anything is rendered. */
export function checkPlayerSong(timeline: StempackTimelineInput, bridges?: SongBridges): void {
  fitPieces(piecesOf(timeline, new Map()).pieces, bridges);
}

/** One song from its scenes. At a cut every other scene is silent until its own next section. */
export async function joinScenes({ files, cuts }: SceneMixes, sections: readonly Pick<SongPiece, 'enter' | 'start'>[], output: string, pace: (share: number) => Promise<void>): Promise<void> {
  const readers = files.map(({ wav }) => new WavReader(wav));
  const out = fs.openSync(output, 'w');
  try {
    const { info } = readers[0];
    const { frames, channels, sampleRate } = info;
    if (readers.some((reader) => reader.info.frames !== frames || reader.info.channels !== channels || reader.info.sampleRate !== sampleRate)) throw Error('The scenes were rendered with different lengths.');
    const at = (frame: number): number => Math.round((frame * sampleRate) / RATE);
    const silent = files.map(({ sceneId }) => cuts.flatMap((cut) => {
      if (sections.some(({ enter, start }) => enter === sceneId && start === cut)) return [];
      return [[at(cut), at(sections.find(({ enter, start }) => enter === sceneId && start > cut)?.start ?? Infinity)]];
    }));
    const size = frames * channels * 4;
    const head = Buffer.from(buildWav({ audioFormat: 3, channels, sampleRate, byteRate: sampleRate * channels * 4, blockAlign: channels * 4, bitsPerSample: 32, fmtChunkSize: 16, dataStart: 44, dataSize: size }, new Uint8Array(0)));
    head.writeUInt32LE(36 + size, 4);
    head.writeUInt32LE(size, 40);
    fs.writeSync(out, head);
    let nonFiniteJoined = 0;
    for (let start = 0; start < frames; start += CHUNK_FRAMES) {
      const sum = new Float32Array(Math.min(CHUNK_FRAMES, frames - start) * channels);
      for (const [index, reader] of readers.entries()) {
        const block = reader.read(start, CHUNK_FRAMES);
        const gain = files[index].gain ?? 1;
        for (const [from, to] of silent[index]) block.fill(0, Math.max(0, from - start) * channels, Math.max(0, Math.min(CHUNK_FRAMES, to - start)) * channels);
        for (let i = 0; i < block.length; i += 1) {
          const v = block[i];
          if (!Number.isFinite(v)) {
            nonFiniteJoined += 1;
            continue;
          }
          sum[i] += gain * Math.max(-16, Math.min(16, v));
        }
      }
      for (let i = 0; i < sum.length; i += 1) {
        if (!Number.isFinite(sum[i])) {
          nonFiniteJoined += 1;
          sum[i] = 0;
        } else if (Math.abs(sum[i]) > 32) {
          sum[i] = Math.max(-32, Math.min(32, sum[i]));
        }
      }
      fs.writeSync(out, new Uint8Array(sum.buffer));
      await pace(start / frames);
    }
    if (nonFiniteJoined > 0) {
      console.warn(`[player-song-export] joinScenes sanitized ${nonFiniteJoined} non-finite (NaN/Inf) float sample(s) before mastering.`);
    }
  } finally {
    fs.closeSync(out);
    for (const reader of readers) reader.close();
  }
}

/** If a raw float WAV from a third-party plug-in carries NaN/Inf samples, write a sanitized copy so sas-audio-tool master never aborts. */
function sanitizeFloatWavIfNeeded(input: string, cleanPath: string): string {
  const reader = new WavReader(input);
  try {
    const { frames, channels, sampleRate, float: isFloat } = reader.info;
    if (!isFloat) return input;
    let hasBad = false;
    for (let start = 0; start < frames && !hasBad; start += CHUNK_FRAMES) {
      const block = reader.read(start, CHUNK_FRAMES);
      for (let i = 0; i < block.length; i += 1) {
        if (!Number.isFinite(block[i]) || Math.abs(block[i]) > 32) {
          hasBad = true;
          break;
        }
      }
    }
    if (!hasBad) return input;
    const out = fs.openSync(cleanPath, 'w');
    let countBad = 0;
    try {
      const size = frames * channels * 4;
      const head = Buffer.from(buildWav({ audioFormat: 3, channels, sampleRate, byteRate: sampleRate * channels * 4, blockAlign: channels * 4, bitsPerSample: 32, fmtChunkSize: 16, dataStart: 44, dataSize: size }, new Uint8Array(0)));
      head.writeUInt32LE(36 + size, 4);
      head.writeUInt32LE(size, 40);
      fs.writeSync(out, head);
      for (let start = 0; start < frames; start += CHUNK_FRAMES) {
        const block = reader.read(start, CHUNK_FRAMES);
        for (let i = 0; i < block.length; i += 1) {
          const v = block[i];
          if (!Number.isFinite(v)) {
            countBad += 1;
            block[i] = 0;
          } else if (Math.abs(v) > 32) {
            block[i] = Math.max(-32, Math.min(32, v));
          }
        }
        fs.writeSync(out, new Uint8Array(block.buffer, block.byteOffset, block.byteLength));
      }
      console.warn(`[player-song-export] Sanitized ${countBad} non-finite (NaN/Inf) sample(s) in mix before mastering.`);
    } finally {
      fs.closeSync(out);
    }
    return cleanPath;
  } finally {
    reader.close();
  }
}

/** The song as loud as a streaming master, in 16 bits at 48 kHz: what the player's file has in it. */
export async function songSound({ file, mixWav, scenes, timeline, resample, master, signal, onProgress = () => undefined }: SongSoundInput): Promise<[Int16Array, Int16Array]> {
  const [whole, clean, even, loud] = [`${file}.whole.wav`, `${file}.clean.wav`, `${file}.48k.wav`, `${file}.loud.wav`];
  try {
    const { pieces, frames } = piecesOf(timeline, new Map());
    const pace = pacer(signal, () => undefined);
    let input = mixWav;
    if (scenes) await joinScenes(scenes, pieces, input = whole, pace);
    if (!input) throw Error('There is no mix to make the song from.');
    input = sanitizeFloatWavIfNeeded(input, clean);
    if (openWav(input).sampleRate !== RATE) {
      onProgress(0, 'Resampling to 48 kHz');
      await resample(input, even, RATE, signal);
      input = sanitizeFloatWavIfNeeded(even, clean);
    }
    onProgress(0.2, 'Making it as loud as other songs');
    const { targetLufs, ceilingDbtp } = MASTER_PRESETS.streaming;
    await master(input, loud, targetLufs, ceilingDbtp, signal);
    signal?.throwIfAborted();
    return await sound(loud, frames, pace);
  } finally {
    await clearAway([whole, clean, even, loud]);
  }
}

/** Now and then says how far it is, lets the thread hear of a stop, and stops. */
function pacer(signal: AbortSignal | undefined, say: (share: number) => void): (share: number) => Promise<void> {
  let rested = performance.now();
  return async (share) => {
    if (performance.now() - rested < STRETCH_MS) return;
    say(share);
    await new Promise((turn) => setImmediate(turn));
    signal?.throwIfAborted();
    rested = performance.now();
  };
}

/** Measures scenes with the audio tool. `file` is where they are put for it, and is taken away again. */
export function sceneMeasurer(tool: AudioToolCommand, file: string, signal?: AbortSignal): MeasureScenes {
  return async (scenes, bpm) => {
    const size = scenes.reduce((sum, { sound: [left] }) => sum + left.length * 4, 0);
    try {
      const out = fs.openSync(file, 'wx');
      try {
        const head = Buffer.from(buildWav({ audioFormat: 1, channels: 2, sampleRate: RATE, byteRate: RATE * 4, blockAlign: 4, bitsPerSample: 16, fmtChunkSize: 16, dataStart: 44, dataSize: size }, new Uint8Array(0)));
        head.writeUInt32LE(36 + size, 4);
        head.writeUInt32LE(size, 40);
        fs.writeSync(out, head);
        for (const { sound: [left, right] } of scenes) {
          const both = new Int16Array(left.length * 2);
          for (let i = 0; i < left.length; i += 1) [both[2 * i], both[2 * i + 1]] = [left[i], right[i]];
          fs.writeSync(out, new Uint8Array(both.buffer));
        }
      } finally {
        fs.closeSync(out);
      }
      const parts = scenes.map(({ sound: [left], ticks }) => `${left.length}:${ticks}`).join();
      const run = await runAudioTool(tool, ['song-scenes', '--input', file, '--bpm', String(bpm), '--scenes', parts], { timeoutMs: 120_000, signal });
      const reply = run.code === 0 ? lastJsonLine(run.stdout) : null;
      if (!reply) throw failure(run, 'Measuring the scenes');
      return reply.scenes as SceneCharacter[];
    } finally {
      await clearAway([file]);
    }
  };
}

export async function writePlayerSongFile(input: PlayerSongInput): Promise<PlayerSongReport> {
  const { file, timeline, sceneNames, bridges, visuals, signal, onProgress = () => undefined } = input;
  const channels = await songSound(input);
  const { pieces, frames } = piecesOf(timeline, sceneNames);
  const { bytes, scenes, large, pictures } = await writePlayerSong(
    { channels, pieces: [...pieces.slice(0, -1), { ...pieces[pieces.length - 1], end: channels[0].length }], frames, bpm: timeline.bpm, bridges, visuals },
    pacer(signal, (share) => onProgress(0.4 + 0.6 * share, 'Writing the song')),
  );
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  return { path: file, bytes: bytes.length, scenes, frames: channels[0].length, large, ...(pictures ? { pictures } : {}) };
}

/** Left and right as 16-bit sound, at least as long as the song. */
async function sound(wav: string, least: number, pace: (share: number) => Promise<void>): Promise<[Int16Array, Int16Array]> {
  const reader = new WavReader(wav);
  try {
    const { frames, channels: sides } = reader.info;
    const out: [Int16Array, Int16Array] = [new Int16Array(Math.max(frames, least)), new Int16Array(Math.max(frames, least))];
    for (let start = 0; start < frames; start += CHUNK_FRAMES) {
      const block = reader.read(start, CHUNK_FRAMES);
      for (let i = 0; i < block.length / sides; i += 1) {
        for (const side of [0, 1]) out[side][start + i] = Math.max(-32768, Math.min(32767, Math.round(block[i * sides + Math.min(side, sides - 1)] * 32768)));
      }
      await pace(0);
    }
    return out;
  } finally {
    reader.close();
  }
}
