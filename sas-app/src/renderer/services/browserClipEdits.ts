/**
 * Trim and cue points of an audio track on the Web, with Desktop's rules (core-audio-clip-edit.ts). They are kept with
 * the track (`meta.cuePoints`, `rawAudio`, `rawCuePoints`, `trimWindow`), so Undo, a copy and the song file carry them.
 * A trim cuts its own WAV out of the raw file, which stays as it was: every player hears the trim without knowing of it.
 */
import { buildWav, parseWavHeader } from '../../shared/audio/loop-wav';
import { isTrackAudio, type TrackAudio } from '../../shared/sasplay/track-audio';
import { parseCues, parseTrimWindow, shiftCuesForTrim } from '../../shared/audio/trim-cues';
import type { PluginCuePoints } from '../../shared/types/plugin-sdk.types';

type Meta = Record<string, unknown>;
export interface ClipFiles {
  /** Keeps the file at a path a panel gave, and names it with its rate and length. */
  name(path: string): Promise<TrackAudio>;
  read(audio: TrackAudio): Promise<ArrayBuffer>;
  keep(wav: Uint8Array): Promise<TrackAudio>;
  path(audio: TrackAudio): string;
  refuse(message: string): Error;
}
/** `label`: the Undo step. Without one the edit makes no sound of its own and belongs to the step before it. */
export interface ClipEdit { change: Meta; label?: string; answer?: { filePath: string; cuePoints: PluginCuePoints | null } }

export const CLIP_READS = ['getCuePoints', 'getRawCuePoints', 'getRawAudioFilePath', 'getTrimWindow'] as const;
export const CLIP_EDITS = new Set(['setCuePoints', 'setRawCuePoints', 'setRawAudioFilePath', 'setTrimWindow', 'commitTrimWindow']);

const rawOf = (meta: Meta | undefined): TrackAudio | null => (isTrackAudio(meta?.rawAudio) ? meta.rawAudio : null);

export function readClip(method: string, meta: Meta | undefined, files: Pick<ClipFiles, 'path'>): unknown {
  if (method === 'getCuePoints') return parseCues(meta?.cuePoints);
  if (method === 'getRawCuePoints') return parseCues(meta?.rawCuePoints);
  if (method === 'getTrimWindow') return parseTrimWindow(meta?.trimWindow);
  const raw = rawOf(meta);
  return raw && files.path(raw);
}

export async function editClip(method: string, meta: Meta | undefined, args: readonly unknown[], files: ClipFiles): Promise<ClipEdit> {
  const [value] = args;
  const kept = <T>(key: string, parse: (raw: unknown) => T | null, wrong: string): ClipEdit => {
    const parsed = value === null ? null : parse(value);
    if (value !== null && !parsed) throw files.refuse(`${method}: ${wrong}`);
    return { change: { meta: { [key]: parsed ?? undefined } } };
  };
  switch (method) {
    case 'setCuePoints':
      if (value !== null && !isTrackAudio(meta?.audio)) throw files.refuse(`${method}: the track has no audio clip yet (place audio on it first)`);
      return kept('cuePoints', parseCues, 'invalid cue points');
    case 'setRawCuePoints': return kept('rawCuePoints', parseCues, 'invalid cue points');
    case 'setTrimWindow':
      return kept('trimWindow', parseTrimWindow, 'start_sample must be a non-negative integer and duration_samples a positive integer');
    case 'setRawAudioFilePath':
      if (value !== null && typeof value !== 'string') throw files.refuse(`${method}: filePath must be a string, got ${typeof value}`);
      return { change: { meta: { rawAudio: value ? await files.name(value) : undefined } } };
    default: return trim(method, meta, args, files);
  }
}

async function trim(method: string, meta: Meta | undefined, [from, length]: readonly unknown[], files: ClipFiles): Promise<ClipEdit> {
  const window = parseTrimWindow({ start_sample: from, duration_samples: length });
  if (!window) throw files.refuse(`${method}: startSample must be a non-negative integer and durationSamples a positive integer`);
  const raw = rawOf(meta);
  if (!raw) throw files.refuse(`${method}: no raw audio file is recorded for this track`);
  const { start_sample: start, duration_samples: frames } = window;
  const wav = new Uint8Array(await files.read(raw));
  const fmt = parseWavHeader(wav);
  const total = Math.floor(fmt.dataSize / fmt.blockAlign);
  if (start + frames > total) throw files.refuse(`${method}: the window [${start}, ${start + frames}) ends past the raw file's ${total} frames`);
  const at = fmt.dataStart + start * fmt.blockAlign;
  const audio = await files.keep(buildWav(fmt, wav.subarray(at, at + frames * fmt.blockAlign)));
  const cuePoints = shiftCuesForTrim(parseCues(meta?.rawCuePoints), start, frames);
  return {
    // It starts with the scene again, and is no longer the loop it was, if it was one.
    change: {
      contentType: 'audio',
      meta: { audio: { ...audio, rate: fmt.sampleRate, frames, offset: 0 }, sample: undefined, cuePoints: cuePoints ?? undefined, trimWindow: window },
    },
    label: 'Trim audio',
    answer: { filePath: files.path(audio), cuePoints },
  };
}

type PanelInvoke = (pluginId?: string, method?: string, args?: unknown[], sceneId?: string | null, step?: unknown) => Promise<unknown>;
const TAKES_TURNS = new Set([...CLIP_EDITS, 'writeAudioClip', 'setAudioOffsetSamples']);

/**
 * These edits read a file, or the clip as it is, before they save. Each waits for the one before it: a clip moved and trimmed
 * in one moment is both, in the order it was asked. `sceneNow` is the scene a call without one means.
 */
export function clipEditsInTurn(invoke: PanelInvoke, sceneNow: () => string | null | undefined): PanelInvoke {
  let last: Promise<unknown> = Promise.resolve();
  return (pluginId, method, args, sceneId, step) => {
    if (!method || !TAKES_TURNS.has(method)) return invoke(pluginId, method, args, sceneId, step);
    const scene = sceneId || sceneNow();
    const mine = last.then(() => invoke(pluginId, method, args, scene, step));
    last = mine.catch(() => undefined);
    return mine;
  };
}
