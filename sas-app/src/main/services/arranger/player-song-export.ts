/**
 * The arrangement as one file for the song player (.sasplay): the printed mix, as loud as a streaming master, written by the
 * same writer as a song that the Web publishes (shared/sasplay/player-song.ts), with its limits and its words. Transitions
 * made by the account's service are the Web's own and are not in it.
 */
import * as fs from 'fs';
import { fitPieces, pieceName, writePlayerSong, type SongPiece } from '../../../shared/sasplay/player-song';
import { MASTER_PRESETS } from './arrangement-export-plan';
import { frameOfQn, STEMPACK_RATE as RATE, type StempackTimelineInput } from './stempack-export';
import { CHUNK_FRAMES, openWav, WavReader } from './wav-stream';

/** How long the writer works before it says how far it is and hears of a stop. */
const STRETCH_MS = 100;

export interface PlayerSongInput {
  /** The file to make. */
  file: string;
  /** The arrangement's mix, a WAV at any rate. */
  mixWav: string;
  timeline: StempackTimelineInput;
  /** The scenes' names by id. */
  sceneNames: ReadonlyMap<string, string>;
  resample(input: string, output: string, rate: number, signal?: AbortSignal): Promise<void>;
  /** Writes `output` as a 32-bit float WAV with this loudness. */
  master(input: string, output: string, targetLufs: number, ceilingDbtp: number, signal?: AbortSignal): Promise<void>;
  signal?: AbortSignal;
  onProgress?(share: number, what: string): void;
}

export interface PlayerSongReport { path: string; bytes: number; scenes: number; frames: number; large: boolean }

/** The sections as the player's scenes, and where the last bar ends. The pickup bars are the first section's. */
export function piecesOf({ bpm, pickupBars, sections }: StempackTimelineInput, sceneNames: ReadonlyMap<string, string>): { pieces: SongPiece[]; frames: number } {
  let qn = 0;
  const pieces = sections.filter(({ lengthBars }) => lengthBars > 0).map(({ label, sceneId, lengthBars, meter }, index): SongPiece => {
    const bar = (meter.num * 4) / meter.den;
    const start = frameOfQn(qn, bpm);
    qn += (lengthBars + (index ? 0 : Math.max(0, Math.floor(pickupBars)))) * bar;
    return { name: pieceName(label, sceneNames.get(sceneId ?? '') ?? ''), start, end: frameOfQn(qn, bpm), bar: (bar * 60 * RATE) / bpm };
  });
  return { pieces, frames: frameOfQn(qn, bpm) };
}

/** Throws the writer's own words for a song that the player can't take: asked before anything is rendered. */
export function checkPlayerSong(timeline: StempackTimelineInput): void {
  fitPieces(piecesOf(timeline, new Map()).pieces);
}

export async function writePlayerSongFile({ file, mixWav, timeline, sceneNames, resample, master, signal, onProgress = () => undefined }: PlayerSongInput): Promise<PlayerSongReport> {
  const [even, loud] = [`${file}.48k.wav`, `${file}.loud.wav`];
  try {
    let input = mixWav;
    if (openWav(mixWav).sampleRate !== RATE) {
      onProgress(0, 'Resampling to 48 kHz');
      await resample(mixWav, even, RATE, signal);
      input = even;
    }
    onProgress(0.2, 'Making it as loud as other songs');
    const { targetLufs, ceilingDbtp } = MASTER_PRESETS.streaming;
    await master(input, loud, targetLufs, ceilingDbtp, signal);
    signal?.throwIfAborted();

    const { pieces, frames } = piecesOf(timeline, sceneNames);
    let rested = performance.now();
    const pace = async (share: number): Promise<void> => {
      if (performance.now() - rested < STRETCH_MS) return;
      onProgress(0.4 + 0.6 * share, 'Writing the song');
      await new Promise((turn) => setImmediate(turn));
      signal?.throwIfAborted();
      rested = performance.now();
    };
    const channels = await sound(loud, frames, pace);
    const { bytes, scenes, large } = await writePlayerSong({ channels, pieces: [...pieces.slice(0, -1), { ...pieces[pieces.length - 1], end: channels[0].length }], frames, bpm: timeline.bpm }, pace);
    fs.writeFileSync(file, bytes, { flag: 'wx' });
    return { path: file, bytes: bytes.length, scenes, frames: channels[0].length, large };
  } finally {
    for (const used of [even, loud]) fs.rmSync(used, { force: true });
  }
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
