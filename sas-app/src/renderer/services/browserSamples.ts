/**
 * The loops panel's sample calls on the Web. A file the user picks becomes a WAV in the browser's own storage, named by
 * the SHA-256 of its bytes, and a line in this account's sample list. A sample track of the project names its audio by
 * that digest (`meta.audio`), so the sound stays on this computer and the project says when it is missing.
 */
import { loopEffectProblem, renderLoopEffect, type LoopEffect } from '../../shared/audio/loop-effects';
import { ownSoundDigest } from '../../shared/audio/own-sounds';
import { fitLoop } from '../../shared/audio/loop-fit';
import { parseFilenameBpm } from '../../shared/audio/loop-bpm-label';
import { buildWav, encodeSamples, parseWavHeader, type WavFmt } from '../../shared/audio/loop-wav';
import type { WebSamplePackManifest } from '../../shared/audio/webSamplePackManifest';
import { isTrackAudio, openedAudio, type KeptAudio, type TrackAudio } from '../../shared/sasplay/track-audio';
import { AUDIO_FILE_EXTENSIONS, extractAudioExtension } from '../../shared/utils/audio-extensions';
import type {
  PluginFileDialogOptions, PluginSampleFilter, PluginSampleImportResult, PluginSampleInfo, PluginSampleTrackInfo,
} from '../../shared/types/plugin-sdk.types';
import { createByteStore } from './browserByteStore';
import { browserStorageKey } from './browserClerkLoader';
import { CLIP_READS, editClip, readClip, type ClipEdit, type ClipFiles } from './browserClipEdits';
import { browserLoopEngine, type LoopEngine } from './browserLoopEngine';
import type { BrowserPluginTrack } from './browserPluginState';
import { sha256Hex } from './browserWavImport';
import { filesInZip, isZip, type PickedFile } from './browserZip';

export { openedAudio };
export type { TrackAudio };

interface StoredSample {
  id: string;
  /** The digest of the file as picked: the same file twice is one sample. */
  source: string;
  filename: string;
  audio: KeptAudio;
  bpm: number | null;
  seconds: number;
  bytes: number;
  importedAt: string;
  /** Set when this loop came from a downloaded starter pack so removing the pack removes only its own loops. */
  packId?: string;
}
/** What a track's `meta.sample` says: the library's sample and how it was fitted. */
interface SampleMeta { sampleId?: string; filename?: string; fit?: { bars: number; bpm: number }; effect?: LoopEffect }
interface FittedSample { sourceId: string; filename: string; wav: Uint8Array; bars: number; bpm: number; effect?: LoopEffect }

const store = createByteStore('sas-samples-v1');
const listKey = (): string => browserStorageKey('sas-samples-v1');
const FILES = 'browser-file://';
const AUDIO = 'browser-audio://';
const FITTED = 'web-fit:';
const LOOPS = '@signalsandsorcery/loops';
export const MAX_SAMPLE_BYTES = 200 * 1024 * 1024;
const MISSING = 'its audio is not in this browser (import the file again)';

/** An error with the code the panels read, as the desktop's plug-in host sends it. */
export class SampleError extends Error {
  override readonly name = 'PluginError';
  constructor(readonly code: string, message: string) { super(message); }
}

async function whereKept(sha256: string): Promise<KeptAudio | undefined> {
  for (const storage of ['opfs', 'idb'] as const) {
    if (await store.has(sha256, storage).catch(() => false)) return { sha256, storage };
  }
  return undefined;
}

/** The audio a track plays, or undefined for a track of notes. */
export function trackAudioOf(meta: Record<string, unknown> | undefined): TrackAudio | undefined {
  return isTrackAudio(meta?.audio) ? meta.audio : undefined;
}

export async function readTrackAudio(audio: TrackAudio | null): Promise<ArrayBuffer> {
  // A song file from another browser names that browser's storage; here the same file may be in the other one.
  const kept = audio && await whereKept(audio.sha256);
  if (!kept) throw Error(MISSING);
  try {
    return await (await store.read(kept.sha256, kept.storage)).arrayBuffer();
  } catch {
    throw Error(MISSING);
  }
}

const audioPath = (audio: KeptAudio): string => `${AUDIO}${audio.storage}/${audio.sha256}`;

/** Keeps a finished WAV in this browser, once per content, and gives the path the panels name it by. */
export async function keepAudio(wav: Uint8Array): Promise<string> {
  return audioPath(await keep(wav));
}

/** True when audio bytes for `sha256` are already stored in this browser's OPFS or IndexedDB. */
export async function hasLocalAudioBytes(sha256: string): Promise<boolean> {
  return (await whereKept(sha256)) !== undefined;
}

/** Stores verified audio bytes under `sha256` if not already present locally. */
export async function storeLocalAudioBytes(sha256: string, bytes: Uint8Array): Promise<void> {
  if (await whereKept(sha256)) return;
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  await store.write(sha256, copy);
}

/** The bytes behind such a path. */
export async function readAudioPath(path: string): Promise<ArrayBuffer> {
  const own = ownSoundDigest(path);
  const [storage, sha256] = own ? ['opfs', own] : path.startsWith(AUDIO) ? path.slice(AUDIO.length).split('/') : [];
  const audio = { storage, sha256 };
  if (!isTrackAudio(audio)) throw new SampleError('FILE_NOT_FOUND', path ? `Audio file not found: ${path}` : 'filePath is required');
  return readTrackAudio(audio);
}

function readList(): StoredSample[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(listKey()) ?? '[]');
    return Array.isArray(list) ? list.filter((s): s is StoredSample => typeof s?.id === 'string' && isTrackAudio(s.audio)) : [];
  } catch {
    return [];
  }
}

const isFull = (error: unknown): boolean => error instanceof DOMException && error.name === 'QuotaExceededError';
const words = (error: unknown): string => isFull(error)
  ? 'this browser has no room left for more audio; nothing was added'
  : error instanceof Error ? error.message : String(error);

const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_PAGES = 'sas-samples-open';

/**
 * Deletes the audio nothing names any more, as the page loads and before it reads a project. A file stays while any text
 * of this browser's storage holds its name (every account, every project, the sample list, a record that cannot be
 * read), while another Studio page is open (its Undo may hold a deleted track), and for a day after it was written.
 */
export function sweepAudio(now = Date.now()): Promise<number> {
  const { locks } = navigator;
  if (!locks) return Promise.resolve(0);
  const sweep = removeUnnamed(locks, now);
  // Held until the page goes. Nothing is kept or placed before it is granted, so no sweep can take a file in use.
  ready = sweep.then(() => new Promise<void>(resolve => {
    locks.request(OPEN_PAGES, { mode: 'shared' }, () => {
      resolve();
      return new Promise<void>(() => undefined);
    }).catch(() => resolve());
  }));
  return sweep;
}
let ready: Promise<void> = Promise.resolve();

async function removeUnnamed(locks: LockManager, now: number): Promise<number> {
  return locks.request(OPEN_PAGES, { ifAvailable: true }, async lock => {
    if (!lock) return 0;
    const old = (await store.written().catch(() => [])).filter(f => /^[a-f0-9]{64}$/.test(f.name) && now - f.at > DAY_MS);
    if (!old.length) return 0;
    const texts = Array.from({ length: localStorage.length }, (_, i) => localStorage.getItem(localStorage.key(i) ?? '') ?? '');
    const unused = old.filter(f => !texts.some(text => text.includes(f.name)));
    for (const { name } of unused) await store.remove(name, 'opfs');
    return unused.length;
  }).catch((error: unknown) => {
    console.warn('[BrowserSamples] unused audio was not removed:', error);
    return 0;
  });
}

async function keep(wav: Uint8Array): Promise<KeptAudio> {
  await ready;
  const sha256 = await sha256Hex(wav);
  const kept = await whereKept(sha256);
  if (kept) return kept;
  const bytes = wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) as ArrayBuffer;
  try {
    return { sha256, storage: await store.write(sha256, bytes) };
  } catch (error) {
    throw isFull(error) ? new SampleError('STORAGE_FULL', words(error)) : error;
  }
}

/** WAV, RF64 or AIFF by its first bytes. */
function isForEngine(bytes: Uint8Array): boolean {
  const [kind, form] = [0, 8].map(at => String.fromCharCode(...bytes.subarray(at, at + 4)));
  return ((kind === 'RIFF' || kind === 'RF64') && form === 'WAVE') || (kind === 'FORM' && (form === 'AIFF' || form === 'AIFC'));
}

/**
 * A WAV stays as it is. Another kind of WAV and an AIFF are read as on the desktop, at their own rate (a browser converts
 * the one to 48 kHz and may refuse the other); any other file the browser can decode. Both become a 32-bit float WAV.
 */
export async function asWav(bytes: Uint8Array, engine: Pick<LoopEngine, 'read'> = browserLoopEngine): Promise<Uint8Array> {
  let fmt: WavFmt | undefined;
  try { fmt = parseWavHeader(bytes); } catch { /* not a WAV */ }
  if (fmt && fmt.channels > 0 && fmt.sampleRate > 0 &&
      ((fmt.audioFormat === 1 && [8, 16, 24].includes(fmt.bitsPerSample)) || (fmt.audioFormat === 3 && fmt.bitsPerSample === 32)) &&
      fmt.dataStart + fmt.dataSize <= bytes.length && fmt.dataSize > 0) return bytes;
  if (isForEngine(bytes)) {
    const read = await engine.read(bytes);
    if (read) return read;
  }
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  let audio: AudioBuffer;
  try {
    audio = await new OfflineAudioContext(1, 1, 48000).decodeAudioData(copy);
  } catch {
    throw Error('this browser cannot read the file as audio');
  }
  const channels = Math.min(2, audio.numberOfChannels);
  const samples = new Float64Array(audio.length * channels);
  for (let c = 0; c < channels; c++) {
    const data = audio.getChannelData(c);
    for (let i = 0; i < data.length; i++) samples[i * channels + c] = data[i];
  }
  const out: WavFmt = {
    audioFormat: 3, channels, sampleRate: audio.sampleRate, byteRate: audio.sampleRate * channels * 4,
    blockAlign: channels * 4, bitsPerSample: 32, dataStart: 44, dataSize: samples.length * 4, fmtChunkSize: 16,
  };
  return buildWav(out, encodeSamples(samples, out));
}

const secondsOf = (wav: Uint8Array): number => {
  const fmt = parseWavHeader(wav);
  return fmt.dataSize / fmt.byteRate;
};

const infoOf = (s: StoredSample): PluginSampleInfo => ({
  id: s.id, filename: s.filename, filePath: audioPath(s.audio), category: null, bpm: s.bpm,
  keyTonic: null, keyMode: null, durationSeconds: s.seconds, fileSizeBytes: s.bytes, tags: null,
  importedAt: s.importedAt, origin: 'import',
});

function pickFiles(options: PluginFileDialogOptions | undefined): Promise<File[] | null> {
  const wanted = options?.filters?.flatMap(f => f.extensions).filter(e => e !== '*') ?? [];
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = wanted.length ? wanted.map(e => '.' + e.replace(/^\./, '')).join(',') : AUDIO_FILE_EXTENSIONS.join(',');
    if (options?.multiSelections) input.accept += ',.zip';
    input.multiple = options?.multiSelections === true;
    input.style.display = 'none';
    const done = (files: File[] | null): void => {
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => done(input.files?.length ? Array.from(input.files) : null), { once: true });
    input.addEventListener('cancel', () => done(null), { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

export interface SampleHost {
  engine: LoopEngine;
  audio: {
    ensureContext(): AudioContext | null;
    resume(): Promise<unknown>;
    getState(): { playing: boolean; positionBeats: number; bpm: number; beatsPerBar: number };
    previewOutput(): AudioNode | null;
  };
  /** The active scene's length and tempo. */
  scene(sceneId: string | null | undefined): { bars: number; bpm: number; timeSignature?: string };
  tracks(sceneId: string | null | undefined, pluginId: string): BrowserPluginTrack[];
  warn(title: string, message: string): void;
}

export class BrowserSamples {
  /** The picked files, by the path the page was given for them. */
  private files = new Map<string, PickedFile>();
  private fitted = new Map<string, FittedSample>();
  private preview?: AudioBufferSourceNode;
  private previewRequest = 0;

  constructor(private readonly host: SampleHost) {}

  readonly methods = new Set([
    'showOpenDialog', 'importSamples', 'getSamples', 'getSampleById', 'fitSampleToScene', 'renderSampleEffect', 'previewSample', 'stopPreview',
    'getPluginSampleTracks', 'getSampleTrackInfo', 'getAudioFileBytes', 'getAudioFileInfo', 'getAudioOffsetSamples', ...CLIP_READS,
  ]);

  private readonly clipFiles: ClipFiles = {
    name: async (path) => this.named(path),
    read: readTrackAudio,
    keep,
    path: audioPath,
    refuse: message => new SampleError('VALIDATION_ERROR', message),
  };

  async call(method: string, args: unknown[], pluginId: string, sceneId: string | null | undefined): Promise<unknown> {
    const [first] = args;
    const text = typeof first === 'string' ? first : '';
    switch (method) {
      case 'showOpenDialog': return this.open(first as PluginFileDialogOptions | undefined);
      case 'importSamples': return this.import(Array.isArray(first) ? first.filter((p): p is string => typeof p === 'string') : []);
      case 'getSamples': return this.list(first as PluginSampleFilter | undefined);
      case 'getSampleById': { const sample = this.find(text); return sample ? infoOf(sample) : null; }
      case 'fitSampleToScene': return this.fit(text, sceneId);
      case 'renderSampleEffect': return this.effect(text, args[1], sceneId);
      case 'previewSample': return this.play(text);
      case 'stopPreview': return this.stop();
      case 'getPluginSampleTracks': return this.host.tracks(sceneId, pluginId)
        // A file placed on a track, a recorded take among them, is listed like a loop, as on Desktop.
        .filter(t => t.contentType === 'sample' || t.contentType === 'audio').map(t => this.trackInfo(t));
      case 'getAudioFileBytes': return readAudioPath(await this.keptPath(text));
      case 'getAudioFileInfo': {
        const fmt = parseWavHeader(new Uint8Array(await readAudioPath(await this.keptPath(text))));
        return { durationSeconds: fmt.dataSize / fmt.byteRate, sampleRate: fmt.sampleRate, channels: fmt.channels };
      }
      case 'getAudioOffsetSamples': return trackAudioOf(this.trackOf(text, pluginId, sceneId).meta)?.offset ?? 0;
      case 'getCuePoints': case 'getRawCuePoints': case 'getRawAudioFilePath': case 'getTrimWindow':
        return readClip(method, this.trackOf(text, pluginId, sceneId).meta, this.clipFiles);
      default: return this.sampleOfTrack(this.host.tracks(null, pluginId).find(t => t.id === text));
    }
  }

  private trackOf(id: string, pluginId: string, sceneId: string | null | undefined): BrowserPluginTrack {
    const track = this.host.tracks(sceneId, pluginId).find(t => t.id === id);
    if (!track) throw new SampleError('TRACK_NOT_FOUND', `Track not found: ${id}`);
    return track;
  }

  /** A file the user picked is kept first; any other path is one this browser gave. */
  private async keptPath(path: string): Promise<string> {
    const file = this.files.get(path);
    return file ? keepAudio(await asWav(new Uint8Array(await file.arrayBuffer()), this.host.engine)) : path;
  }

  /** The change of a track that plays the file at `path` from `position` seconds into the scene, in place of what it played. */
  async clipChange(pluginId: string, sceneId: string | null | undefined, [id, path, position]: unknown[]): Promise<Record<string, unknown>> {
    this.trackOf(String(id), pluginId, sceneId);
    if (position !== undefined && position !== null && (typeof position !== 'number' || !Number.isFinite(position))) {
      throw new SampleError('VALIDATION_ERROR', 'writeAudioClip: position must be a number of seconds');
    }
    const file = await this.named(typeof path === 'string' ? path : '');
    const audio = { ...file, offset: Math.round((position ?? 0) * file.rate) };
    // It is no longer the loop it was, if it was one, and the cue points of the clip before it say nothing here.
    return { contentType: 'audio', meta: { audio, sample: undefined, cuePoints: undefined } };
  }

  private async named(path: string): Promise<TrackAudio & { rate: number; frames: number }> {
    const kept = await this.keptPath(path);
    const fmt = parseWavHeader(new Uint8Array(await readAudioPath(kept)));
    const own = ownSoundDigest(kept);
    const [storage, sha256] = own ? ['opfs', own] : kept.slice(AUDIO.length).split('/');
    return { sha256, storage: storage as KeptAudio['storage'], rate: fmt.sampleRate, frames: Math.floor(fmt.dataSize / fmt.blockAlign) };
  }

  /** The change a trim or cue point call makes to its track. */
  async clipEdit(method: string, pluginId: string, sceneId: string | null | undefined, [id, ...rest]: unknown[]): Promise<ClipEdit> {
    return editClip(method, this.trackOf(String(id), pluginId, sceneId).meta, rest, this.clipFiles);
  }

  /** The change of a track whose file moves by whole frames against the scene, or null when it stays. */
  async offsetChange(pluginId: string, sceneId: string | null | undefined, [id, offset]: unknown[]): Promise<Record<string, unknown> | null> {
    const track = this.trackOf(String(id), pluginId, sceneId);
    if (!Number.isSafeInteger(offset)) throw new SampleError('VALIDATION_ERROR', `setAudioOffsetSamples: offset must be a finite integer, got ${String(offset)}`);
    const audio = trackAudioOf(track.meta);
    if ((audio?.offset ?? 0) === offset) return null;
    if (!audio) throw new SampleError('VALIDATION_ERROR', 'setAudioOffsetSamples: the track has no audio');
    let { rate, frames } = audio;
    if (!rate || frames === undefined) {
      const fmt = parseWavHeader(new Uint8Array(await readTrackAudio(audio)));
      [rate, frames] = [fmt.sampleRate, Math.floor(fmt.dataSize / fmt.blockAlign)];
    }
    if (-Number(offset) >= frames) {
      throw new SampleError('VALIDATION_ERROR', `setAudioOffsetSamples: an offset of ${String(offset)} skips the whole clip (${frames} frames)`);
    }
    return { meta: { audio: { ...audio, rate, frames, offset } } };
  }

  private find(id: string): StoredSample | undefined {
    return readList().find(s => s.id === id);
  }

  private async open(options?: PluginFileDialogOptions): Promise<string[] | null> {
    const chosen = await pickFiles(options);
    if (!chosen) return null;
    const files: PickedFile[] = [];
    for (const one of chosen) {
      if (options?.multiSelections && isZip(one)) files.push(...(await filesInZip(one)).filter(f => AUDIO_FILE_EXTENSIONS.includes(extractAudioExtension(f.name))));
      else files.push(one);
    }
    if (chosen.length && !files.length) throw Error('There is no sound in that ZIP. Choose sound files, or another ZIP.');
    return files.map(file => {
      const path = `${FILES}${crypto.randomUUID()}/${file.name}`;
      this.files.set(path, file);
      return path;
    });
  }

  private async import(paths: string[]): Promise<PluginSampleImportResult> {
    const result: Required<PluginSampleImportResult> = { imported: 0, skipped: 0, errors: [], samples: [] };
    for (const path of paths) {
      const file = this.files.get(path);
      const name = path.slice(path.lastIndexOf('/') + 1);
      try {
        if (!file) throw Error('the file is not open in this page; pick it again');
        const { id, duplicate } = await this.importFile(file);
        result.samples.push({ id, sourcePath: path, duplicate });
        result.imported++;
        this.files.delete(path);
      } catch (error) {
        result.errors.push(`${name}: ${words(error)}`);
        result.skipped++;
      }
    }
    return result;
  }

  private async importFile(file: PickedFile): Promise<{ id: string; duplicate: boolean }> {
    await ready;
    if (file.size > MAX_SAMPLE_BYTES) throw Error(`the file is larger than ${MAX_SAMPLE_BYTES / 1024 / 1024} MB`);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const source = await sha256Hex(bytes);
    const id = 'web-sample:' + source;
    const known = this.find(id);
    const importedAt = new Date().toISOString();
    if (known && await whereKept(known.audio.sha256)) {
      this.save({ ...known, importedAt });
      await this.restoreTracks(known);
      return { id, duplicate: true };
    }
    const wav = await asWav(bytes, this.host.engine);
    // As on the desktop: a tempo in the file's name wins, else the analysis, rounded.
    let bpm = parseFilenameBpm(file.name);
    if (bpm == null) {
      const heard = await this.host.engine.bpm(wav).catch((error: unknown) => {
        console.warn('[BrowserSamples] tempo analysis failed:', error);
        return null;
      });
      bpm = heard == null ? null : Math.round(heard);
    }
    const sample = { id, source, filename: file.name, audio: await keep(wav), bpm, seconds: secondsOf(wav), bytes: file.size, importedAt };
    this.save(sample);
    await this.restoreTracks(sample);
    return { id, duplicate: false };
  }

  /** Registers slices from a downloaded loop starter pack into this account's sample list. */
  async importStarterPack(
    packId: string,
    manifest: WebSamplePackManifest,
    bundleBytes: Uint8Array,
  ): Promise<{ imported: number }> {
    await ready;
    let imported = 0;
    const importedAt = new Date().toISOString();
    for (const [sliceId, slice] of Object.entries(manifest.slices ?? {})) {
      if (
        slice.offsetBytes < 0 ||
        slice.lengthBytes <= 0 ||
        slice.offsetBytes + slice.lengthBytes > bundleBytes.byteLength
      ) {
        continue;
      }
      const rawSlice = bundleBytes.slice(slice.offsetBytes, slice.offsetBytes + slice.lengthBytes);
      const wav = await asWav(rawSlice, this.host.engine);
      const source = await sha256Hex(wav);
      const id = `web-starter:${packId}:${sliceId}`;
      const baseLabel = (slice.label?.trim() || sliceId).replace(/\.wav$/i, '');
      const filename = `${baseLabel}.wav`;
      const bpm =
        typeof slice.bpm === 'number' && Number.isFinite(slice.bpm)
          ? Math.round(slice.bpm)
          : parseFilenameBpm(filename);
      const audio = await keep(wav);
      this.save({
        id,
        source,
        filename,
        audio,
        bpm,
        seconds: secondsOf(wav),
        bytes: wav.byteLength,
        importedAt,
        packId,
      });
      imported += 1;
    }
    return { imported };
  }

  /** Removes only loops registered from `packId`, leaving user-imported samples untouched. */
  removeStarterPack(packId: string): number {
    const existing = readList();
    const kept = existing.filter((s) => s.packId !== packId);
    const removed = existing.length - kept.length;
    if (removed > 0) {
      try {
        localStorage.setItem(listKey(), JSON.stringify(kept));
      } catch {
        // Ignore storage errors
      }
    }
    return removed;
  }

  /** A tempo that could not be heard at the import (the engine did not load) is heard before the fit. */
  private async withTempo(sample: StoredSample, wav: Uint8Array): Promise<StoredSample> {
    if (sample.bpm != null) return sample;
    const heard = await this.host.engine.bpm(wav);
    if (heard == null) return sample;
    const known = { ...sample, bpm: Math.round(heard) };
    this.save(known);
    return known;
  }

  /** Tracks that lost this file's fitted audio (a song file opened in another browser) get it back: the fit is exact. */
  private async restoreTracks(sample: StoredSample): Promise<void> {
    for (const track of this.host.tracks(null, LOOPS)) {
      const meta = track.meta?.sample as SampleMeta | undefined;
      const audio = trackAudioOf(track.meta);
      if (meta?.sampleId !== sample.id || !meta.fit || !audio || await whereKept(audio.sha256)) continue;
      try {
        const wav = new Uint8Array(await readTrackAudio(sample.audio));
        const { wav: loop } = await fitLoop({ wav, filename: sample.filename, bpm: sample.bpm }, meta.fit, this.host.engine.stretch);
        const fitted = meta.effect ? renderLoopEffect(loop ?? wav, meta.effect) : loop;
        if (!fitted || await sha256Hex(fitted) !== audio.sha256) throw Error('the file fits differently now; add the loop again');
        await keep(fitted);
      } catch (error) {
        this.host.warn(`${track.name} is still silent`, words(error));
      }
    }
  }

  /** The list is read again at the write, so an import in another tab is kept. */
  private save(sample: StoredSample): void {
    try {
      localStorage.setItem(listKey(), JSON.stringify([...readList().filter(s => s.id !== sample.id), sample]));
    } catch (error) {
      throw isFull(error) ? new SampleError('STORAGE_FULL', words(error)) : error;
    }
  }

  private list(filter?: PluginSampleFilter): PluginSampleInfo[] {
    const query = filter?.searchQuery?.trim().toLowerCase();
    // A file from the Web has no key and no category, so those filters match nothing, as on the desktop.
    if (filter?.key || filter?.category) return [];
    return readList()
      .filter(s => (filter?.bpm == null || s.bpm === filter.bpm) && (!query || s.filename.toLowerCase().includes(query)))
      .sort((a, b) => a.filename.localeCompare(b.filename)).map(infoOf);
  }

  private async fit(id: string, sceneId: string | null | undefined): Promise<PluginSampleInfo> {
    const { bars, bpm } = this.host.scene(sceneId);
    const made = this.fitted.get(id);
    if (made?.bars === bars && made.bpm === bpm) return this.fittedInfo(id, made);
    const { sample, wav } = await this.fitTo(id, sceneId);
    if (!wav) return infoOf(sample);
    return this.hold({ sourceId: sample.id, filename: this.nameOf(sample, `fit_v6_${bars}b_${Math.round(bpm)}bpm`), wav, bars, bpm });
  }

  /**
   * The loop as this scene plays it, with an effect over the whole of it. The desktop cuts the track's own file to the
   * bars; a Web track names the file as picked, so it is fitted first.
   */
  private async effect(id: string, spec: unknown, sceneId: string | null | undefined): Promise<PluginSampleInfo> {
    const problem = loopEffectProblem(spec);
    if (problem) throw new SampleError('VALIDATION_ERROR', `renderSampleEffect: ${problem}`);
    const effect = spec as LoopEffect;
    const { bars, bpm } = effect;
    const { sample, wav, original } = await this.fitTo(id, sceneId, { bars, bpm });
    let out: Uint8Array;
    try { out = renderLoopEffect(wav ?? original, effect); }
    catch (error) { throw new SampleError('ENGINE_ERROR', `The ${effect.effect} was not made: ${words(error)}.`); }
    return this.hold({ sourceId: sample.id, filename: this.nameOf(sample, effect.effect), wav: out, bars, bpm, effect });
  }

  private nameOf({ filename }: StoredSample, what: string): string {
    const dot = filename.lastIndexOf('.');
    return dot > 0 ? `${filename.slice(0, dot)}_${what}${filename.slice(dot)}` : `${filename}_${what}`;
  }

  /** Keeps finished audio until its track is made. */
  private hold(made: FittedSample): PluginSampleInfo {
    // Only the newest wait for their track; one that is never placed must not hold its audio.
    for (const old of [...this.fitted.keys()].slice(0, -7)) this.fitted.delete(old);
    const id = FITTED + crypto.randomUUID();
    this.fitted.set(id, made);
    return this.fittedInfo(id, made);
  }

  private fittedInfo(id: string, { sourceId, filename, wav, bpm }: FittedSample): PluginSampleInfo {
    const sample = this.find(sourceId);
    if (!sample) throw new SampleError('FILE_NOT_FOUND', `Sample not found: ${sourceId}`);
    const { importedAt: _at, origin: _origin, ...info } = infoOf(sample);
    return { ...info, id, filename, bpm, durationSeconds: secondsOf(wav), fileSizeBytes: wav.length };
  }

  private async fitTo(
    id: string, sceneId: string | null | undefined, to?: { bars: number; bpm: number },
  ): Promise<{ sample: StoredSample; original: Uint8Array; wav: Uint8Array | null }> {
    const sample = this.find(id);
    if (!sample) throw new SampleError('FILE_NOT_FOUND', `Sample not found: ${id || '(no sample id)'}`);
    const scene = this.host.scene(sceneId);
    const { bars, bpm } = to ?? scene;
    const { timeSignature = '4/4' } = scene;
    if (timeSignature !== '4/4') throw new SampleError('TIME_SIGNATURE_UNSUPPORTED', `Loops need a 4/4 scene; this scene is in ${timeSignature}.`);
    if (![2, 4, 8, 16].includes(bars)) throw new SampleError('ENGINE_ERROR', `Active scene has bars=${bars}; expected one of {2, 4, 8, 16}`);
    const original = new Uint8Array(await readTrackAudio(sample.audio));
    const result = await this.withTempo(sample, original).then(
      heard => fitLoop({ wav: original, filename: heard.filename, bpm: heard.bpm }, { bars, bpm }, this.host.engine.stretch),
    ).catch((error: unknown) => { throw new SampleError('ENGINE_ERROR', `The loop was not fitted: ${words(error)}.`); });
    if (result.warning) this.host.warn('Loop added unfitted', result.warning);
    return { sample, original, wav: result.wav };
  }

  /** The options of the track that plays a sample, its audio stored first: a full browser adds no track. */
  async trackOptions(id: string, name?: unknown): Promise<Record<string, unknown>> {
    await ready;
    const fit = this.fitted.get(id);
    const sample = fit ? undefined : this.find(id);
    if (!fit && !sample) throw new SampleError('FILE_NOT_FOUND', `Sample not found: ${id || '(no sample id)'}`);
    let audio = sample?.audio;
    if (fit) audio = await keep(fit.wav);
    else if (audio && !await whereKept(audio.sha256)) throw new SampleError('FILE_NOT_FOUND', `${sample?.filename}: ${MISSING}`);
    const filename = fit?.filename ?? sample?.filename ?? '';
    this.fitted.delete(id);
    return {
      name: typeof name === 'string' && name.trim() ? name.trim() : filename,
      contentType: 'sample', volume: 0.75, pan: 0,
      meta: {
        sample: { sampleId: fit?.sourceId ?? id, filename, ...(fit ? { fit: { bars: fit.bars, bpm: fit.bpm } } : {}), ...(fit?.effect ? { effect: fit.effect } : {}) },
        audio,
      },
    };
  }

  private async play(path: string): Promise<void> {
    const request = ++this.previewRequest;
    this.silence();
    const { host } = this;
    const ctx = host.audio.ensureContext();
    if (!ctx) throw new SampleError('ENGINE_ERROR', 'This browser has no audio output');
    await host.audio.resume();
    const buffer = await ctx.decodeAudioData(await readAudioPath(path));
    const output = host.audio.previewOutput();
    if (request !== this.previewRequest || !output) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(output);
    source.onended = () => { if (this.preview === source) this.silence(); };
    this.preview = source;
    source.start(ctx.currentTime + secondsToNextBar(host.audio.getState()));
  }

  private silence(): void {
    const source = this.preview;
    this.preview = undefined;
    if (!source) return;
    source.onended = null;
    try { source.stop(); } catch { /* it never started */ }
    source.disconnect();
  }

  stop(): void {
    this.previewRequest++;
    this.silence();
  }

  private trackInfo(track: BrowserPluginTrack): PluginSampleTrackInfo {
    const meta = track.meta?.sample as SampleMeta | undefined;
    const sample = this.find(meta?.sampleId ?? '');
    const audio = trackAudioOf(track.meta);
    return {
      track: { id: track.id, name: track.name, dbId: track.dbId ?? track.id },
      sample: {
        ...(sample ? infoOf(sample) : {
          category: null, keyTonic: null, keyMode: null, durationSeconds: null, fileSizeBytes: null, tags: null,
        }),
        id: meta?.sampleId ?? '', filename: sample?.filename ?? meta?.filename ?? track.name,
        filePath: audio ? audioPath(audio) : '', bpm: sample?.bpm ?? meta?.fit?.bpm ?? null,
      },
      volume: track.volume, pan: track.pan,
    };
  }

  private sampleOfTrack(track: BrowserPluginTrack | undefined): { sampleId: string; fileName: string; bpm?: number } | null {
    if (track?.contentType !== 'sample') return null;
    const { sample } = this.trackInfo(track);
    return { sampleId: sample.id, fileName: sample.filename, ...(sample.bpm != null ? { bpm: sample.bpm } : {}) };
  }
}

/** A preview joins the playing scene on its next bar; within 40 ms of a bar line it starts at once. */
export function secondsToNextBar(state: { playing: boolean; positionBeats: number; bpm: number; beatsPerBar: number }): number {
  if (!state.playing || !(state.bpm > 0) || !(state.beatsPerBar > 0)) return 0;
  const beat = 60 / state.bpm;
  const into = (((state.positionBeats % state.beatsPerBar) + state.beatsPerBar) % state.beatsPerBar) * beat;
  const left = state.beatsPerBar * beat - into;
  return into <= 0.04 || left <= 0.04 ? 0 : left;
}
