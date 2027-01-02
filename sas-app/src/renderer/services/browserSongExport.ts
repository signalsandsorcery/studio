/**
 * The Arranger's song as WAV files on Web, as Desktop's export makes them (main/tools/core/core-transport-handlers.ts): the Mix -
 * the song as it is heard, 32-bit float, without the master's effects -, a master made from it, and one stem for each panel.
 * They have Desktop's names, tail rule and report. The sound is made offline by the nodes Play uses (browserSongMix.ts), then
 * given to the browser's downloads: one file as it is, more than one in a ZIP. Editable stems - one song-long file for every
 * track of every scene - and the Ableton hand-off need the desktop app.
 */
import type { SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { buildWav } from '../../shared/audio/loop-wav';
import { makeMaster, type MasterSettings } from '../../shared/audio/master';
import { resample, RESAMPLER } from '../../shared/audio/resample';
import type { ArrangementExportMaster, ArrangementExportSummary } from '../../shared/types/arrangement-editor.types';
import type { PluginAppToolResult } from '../../shared/types/plugin-sdk.types';
import { crc32 } from '../../shared/utils/crc32';
import { toErrorMessage } from '../../shared/utils/error-message';
import { panelLabel } from '../../shared/utils/panel-label';
import { sanitizeFileBaseName } from '../../shared/utils/sanitize-text';
import { StoreZip } from '../../shared/utils/store-zip';
import { PRESET_VALUES } from '../components/arranger/arrangement-export-form';
import type { BrowserProjectState } from './browserProjectPersistence';
import { breathe, makePart, mixSong, MOST_LATENCY_SECONDS, planSong, RING_SECONDS, songParts, type SongPart, type SongPlan } from './browserSongMix';
import { renderOffline } from './browserLoadWatch';

const RATE = 48000;
/** Desktop's tail: until the sound stays under this level, and never longer than this. */
const TAIL_SECONDS = 10;
const TAIL_FLOOR = 10 ** (-90 / 20);
/** A sound that still goes on at the limit fades out over this, as on Desktop. */
const LIMIT_FADE_SECONDS = 0.25;
/** A browser's compressor lets the first tenth of a second through too quietly. It runs this long before a part begins. */
const LEAD = RATE / 2;
/** The whole song is held in memory twice while the file is made: 20 minutes are 0.9 GB. */
const LONGEST_SECONDS = 20 * 60;
/** All files of one export together. The browser holds them until they are saved. */
const MOST_BYTES = 2 * 1024 ** 3;
/** Desktop's limit: the stems together less the Mix stay under this. */
const NULL_TEST_DB = -60;
/** The page draws and hears a press at least this often while numbers are worked out. */
const STRETCH_MS = 12;
const PIECE_BYTES = 4 * 1024 ** 2;

export type SongExportAnswer = PluginAppToolResult & { changes?: Record<string, unknown> };

interface Job {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  progress: number;
  message: string;
  error?: string;
  summary?: ArrangementExportSummary;
  stop: AbortController;
}

type Files = ArrangementExportSummary['files'];
type Kind = 'mix' | 'master' | 'stem' | 'sasplay';
type Bits = 16 | 24 | 32;

/** What to make. */
interface Wanted {
  mix: boolean;
  stems: boolean;
  stemBits: 24 | 32;
  master: (MasterSettings & { label: string; rate: number }) | null;
  sasplay: boolean;
  tail: number | null;
}

export type MakeSasplay = (
  plan: SongPlan,
  signal: AbortSignal,
  progress: (percent: number, message: string) => void,
) => Promise<{ bytes: Uint8Array<ArrayBuffer>; scenes: number; large: boolean; frames: number; transitions: number }>;

export interface SongSound {
  audio: AudioBuffer;
  /** Where the song begins in `audio`, and how long it is with its tail. */
  from: number;
  frames: number;
}

/** What a file of this sound holds: its highest value, and whether both sides are the same. */
export function measureSong({ audio, from, frames }: SongSound): { peakDbfs: number | null; mono: boolean } {
  const [left, right] = [audio.getChannelData(0), audio.getChannelData(1)];
  let peak = 0;
  let mono = true;
  for (let i = from; i < from + frames; i += 1) {
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
    if (left[i] !== right[i]) mono = false;
  }
  return { peakDbfs: peak > 0 ? 20 * Math.log10(peak) : null, mono };
}

/** How many frames the song has with its own tail: up to the last value that can be heard, never less than the song. */
export function withTail(audio: AudioBuffer, from: number, song: number): number {
  let last = Math.min(audio.length, from + song + TAIL_SECONDS * RATE) - 1;
  const [left, right] = [audio.getChannelData(0), audio.getChannelData(1)];
  while (last >= from + song && Math.abs(left[last]) < TAIL_FLOOR && Math.abs(right[last]) < TAIL_FLOOR) last -= 1;
  return last + 1 - from;
}

/** Let a sound that reaches the limit of the tail end without a click. One that ended by itself is left alone. */
export function fadeAtLimit(audio: AudioBuffer, from: number, song: number, frames: number): void {
  if (frames < song + TAIL_SECONDS * RATE) return;
  const fade = LIMIT_FADE_SECONDS * RATE;
  for (const channel of [0, 1]) {
    const sound = audio.getChannelData(channel);
    for (let i = 1; i <= fade; i += 1) sound[from + frames - i] *= (i - 1) / fade;
  }
}

/**
 * The planned song in one buffer. `tail` in seconds, or null for as long as it sounds. It is made part by part: all scenes in one
 * go take more than the square of the song's length, and the page stands still meanwhile. At each of the `cuts`, in frames, the
 * song begins anew: nothing of what was before rings on there, it ends over 2 ms.
 */
export async function renderSong(
  plan: SongPlan, tail: number | null, signal: AbortSignal, progress: (share: number, message: string) => void, cuts: readonly number[] = [],
): Promise<SongSound> {
  if (plan.frames > LONGEST_SECONDS * RATE) throw Error(`A browser can write a song of up to ${LONGEST_SECONDS / 60} minutes. The desktop app writes longer ones.`);
  const audio = new AudioBuffer({ numberOfChannels: 2, sampleRate: RATE, length: plan.frames + Math.round((tail ?? TAIL_SECONDS) * RATE) });
  const parts = songParts(plan);
  const work = parts.reduce((sum, { start, end }) => sum + end - start, 0);
  let done = 0;
  for (const [index, part] of parts.entries()) {
    progress(done / work, `part ${index + 1} of ${parts.length}`);
    for (const start of [part.start, ...cuts.filter((cut) => cut > part.start && cut < part.end)]) {
      await mixInto(audio, plan, part, signal, start, cuts.find((cut) => cut > start) ?? Infinity);
    }
    done += part.end - part.start;
  }
  if (tail !== null) return { audio, from: 0, frames: audio.length };
  const frames = withTail(audio, 0, plan.frames);
  fadeAtLimit(audio, 0, plan.frames, frames);
  return { audio, from: 0, frames };
}

const CUT_FRAMES = 96;
/** A synth or an effect may give a value that is no number, or one far too large: +24 dB over full scale is the most a part has. */
const MOST_VALUE = 16;
/** So many such frames are a click. Where there are more, an effect has broken down, and silence in its place would hide that. */
const MOST_BROKEN_FRAMES = RATE / 10;
/** Puts right such values, and returns in how many frames there was no number. */
export function mendSound(channels: readonly Float32Array[]): number {
  let broken = 0;
  for (let i = 0; i < channels[0].length; i += 1) {
    let whole = true;
    for (const sound of channels) {
      const value = sound[i];
      if (Math.abs(value) <= MOST_VALUE) continue;
      if (Number.isFinite(value)) sound[i] = Math.sign(value) * MOST_VALUE;
      else {
        sound[i] = 0;
        whole = false;
      }
    }
    if (!whole) broken += 1;
  }
  return broken;
}

/** Add one part of the song from `start` on, with what its notes and effects hold after it, to `audio`: nothing from `end` on. */
async function mixInto(audio: AudioBuffer, plan: SongPlan, part: SongPart, signal: AbortSignal, start: number, end: number): Promise<void> {
  const layers = await makePart(plan, part, { signal, turn: 'later' });
  // The effects hold the sound back a little: that much more is made, and left out of the file.
  const wait = Math.ceil(RATE * MOST_LATENCY_SECONDS);
  const frames = Math.min(part.end + RING_SECONDS * RATE, audio.length, end) - start;
  const ctx = new OfflineAudioContext(2, LEAD + frames + wait, RATE);
  const mix = mixSong(ctx, ctx.destination, plan, layers, LEAD - start);
  try {
    if (!(await mix.ready())) throw Error('The ducking and curves could not be loaded. Try again.');
    if (!(await mix.effectsReady())) throw Error('The effects could not be loaded. Try again.');
    signal.throwIfAborted();
    const from = Math.round(mix.latency * RATE);
    if (from > wait) throw Error('The effects hold the sound back too long.');
    mix.start(LEAD - start, start);
    const made = await renderOffline(ctx);
    signal.throwIfAborted();
    const heard = [0, 1].map((channel) => made.getChannelData(channel));
    if (mendSound(heard) > MOST_BROKEN_FRAMES) {
      throw Error(`The sound of “${plan.project.scenes[part.sceneId]?.name || 'a scene'}” breaks down: one of its effects or synths gives no usable sound. Turn its effects off one by one to find which.`);
    }
    for (const channel of [0, 1]) {
      const [song, sound] = [audio.getChannelData(channel), heard[channel]];
      for (let i = 0; i < frames; i += 1) song[start + i] += sound[LEAD + from + i] * Math.min(1, (end - start - i) / CUT_FRAMES);
    }
  } finally {
    mix.close();
  }
}

/** The bytes of a WAV: its head, and its samples. A 16-bit or 24-bit file holds nothing over full scale. */
export function wavParts(channels: readonly Float32Array[], bitDepth: Bits, sampleRate: number): [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>] {
  const [left, right] = channels;
  const values = new Float32Array(left.length * 2);
  for (let i = 0; i < left.length; i += 1) {
    if (!Number.isFinite(left[i]) || !Number.isFinite(right[i])) throw Error('A track of this song sounds with values that cannot be written to a file.');
    values[2 * i] = left[i];
    values[2 * i + 1] = right[i];
  }
  let data = new Uint8Array(values.buffer);
  if (bitDepth !== 32) {
    const [bytes, steps] = [bitDepth / 8, 2 ** (bitDepth - 1)];
    data = new Uint8Array(values.length * bytes);
    for (let i = 0; i < values.length; i += 1) {
      const step = Math.min(steps - 1, Math.max(-steps, Math.round(values[i] * steps)));
      for (let b = 0; b < bytes; b += 1) data[i * bytes + b] = step >> (8 * b);
    }
  }
  const blockAlign = bitDepth / 4;
  const head = Uint8Array.from(buildWav({
    audioFormat: bitDepth === 32 ? 3 : 1, channels: 2, sampleRate, byteRate: sampleRate * blockAlign, blockAlign, bitsPerSample: bitDepth,
    dataStart: 44, dataSize: data.length, fmtChunkSize: 16,
  }, new Uint8Array(0)));
  const view = new DataView(head.buffer);
  view.setUint32(4, 36 + data.length, true);
  view.setUint32(40, data.length, true);
  return [head, data];
}

/** The song with one panel's tracks only. What they duck to, and every curve, stays as it is in the whole song. */
const onlyPanel = (plan: SongPlan, pluginId: string): SongPlan => ({ ...plan, layers: plan.layers.filter(({ track }) => track.pluginId === pluginId) });

/** The panels with a track that is heard in the song. */
function heardPanels({ layers, lowered }: SongPlan): string[] {
  const silent = new Set<string>(lowered.silentStems);
  return [...new Set(layers.filter(({ track }) => !silent.has(track.id)).map(({ track }) => track.pluginId))];
}

const channelsOf = ({ audio, from, frames }: SongSound): Float32Array[] => [0, 1].map((c) => audio.getChannelData(c).subarray(from, from + frames));

function peakDb(channels: readonly Float32Array[]): number | null {
  let peak = 0;
  for (const sound of channels) for (let i = 0; i < sound.length; i += 1) peak = Math.max(peak, Math.abs(sound[i]));
  return peak > 0 ? 20 * Math.log10(peak) : null;
}

/** File names of one export: no two are the same, with or without capitals. */
function namer(name: string): (label: string) => string {
  const used = new Set<string>();
  return (label) => {
    let file = `${name} ${label}`;
    for (let n = 2; used.has(file.toLowerCase()); n += 1) file = `${name} ${label} ${n}`;
    used.add(file.toLowerCase());
    return `${file}.wav`;
  };
}

export interface MadeExport { name: string; parts: BlobPart[]; type: string; summary: ArrangementExportSummary }

/** Make everything that was asked for. Any failure means that there is no file at all. */
export async function makeExport(
  name: string,
  plan: SongPlan,
  wanted: Wanted,
  signal: AbortSignal,
  progress: (percent: number, message: string) => void,
  render: typeof renderSong = renderSong,
  makeSasplay?: MakeSasplay,
): Promise<MadeExport> {
  const panels = wanted.stems ? heardPanels(plan) : [];
  const needWav = wanted.mix || wanted.master !== null || panels.length > 0;
  /** Shares of the work: a stem takes about as long as its part of the mix. */
  const whole = (needWav ? 1 : 0) + (panels.length ? 1 : 0) + (wanted.master ? 0.5 : 0) + (wanted.sasplay ? 1 : 0);
  let done = 0;
  const follow = (share: number, what: string) => (part: number, message: string): void => progress(((done + share * part) / whole) * 99, message ? `${what}: ${message}` : what);

  const alone = Number(wanted.mix) + Number(wanted.master !== null) + panels.length + Number(wanted.sasplay) === 1;
  const files: Files = [];
  const zip = new StoreZip(new Date());
  const parts: BlobPart[] = [];
  const warnings: string[] = [];
  let frames = plan.frames;
  let mono = false;
  let nullTest: ArrangementExportSummary['nullTest'] = null;
  let master: ArrangementExportMaster | null = null;

  if (needWav) {
    const mix = await render(plan, wanted.tail, signal, follow(1, 'Mixing the song'));
    done += 1;
    frames = mix.frames;
    const size = frames * ((wanted.mix ? 8 : 0) + panels.length * (wanted.stemBits / 4) + (wanted.master ? (wanted.master.bitDepth / 4) * (wanted.master.rate / RATE) : 0));
    if (size > MOST_BYTES) throw Error(`These files are ${(size / 1024 ** 3).toFixed(1)} GB together, and a browser can make 2 GB at once. Choose 24-bit stems, or export the stems and the rest one after the other.`);

    const mixed = channelsOf(mix);
    await breathe();
    const measured = measureSong(mix);
    mono = measured.mono;
    const { peakDbfs } = measured;
    const fileOf = namer(name);
    const add = async (kind: Kind, label: string, path: string, channels: readonly Float32Array[], bitDepth: Bits, sampleRate: number, peak: number | null): Promise<void> => {
      await breathe();
      const [head, data] = wavParts(channels, bitDepth, sampleRate);
      if (alone) parts.push(head, data);
      else {
        let sum = crc32(head);
        for (let at = 0; at < data.length; at += PIECE_BYTES) {
          await breathe();
          signal.throwIfAborted();
          sum = crc32(data.subarray(at, at + PIECE_BYTES), sum);
        }
        // A blob, so that the browser may keep it outside the page's memory.
        parts.push(zip.add(`${name}/${path}`, head.length + data.length, sum), new Blob([head, data]));
      }
      files.push({ kind, label: alone ? path : label, path, bitDepth, sampleRate, peakDbfs: peak });
    };
    if (mono) warnings.push('MONO_CONTENT: both sides are the same');
    if (wanted.mix) await add('mix', 'Mix', alone ? `${name}.wav` : fileOf('Mix'), mixed, 32, RATE, peakDbfs);

    if (panels.length) {
      await breathe();
      const rest = mixed.map((sound) => sound.slice());
      for (const pluginId of panels) {
        const label = panelLabel(pluginId);
        const own = onlyPanel(plan, pluginId);
        // Every stem is as long as the Mix and ends as it ends, so that they add up to it.
        const { audio } = await render(own, wanted.tail ?? TAIL_SECONDS, signal, follow(1 / panels.length, `Stem ${label}`));
        if (wanted.tail === null) fadeAtLimit(audio, 0, plan.frames, frames);
        const channels = channelsOf({ audio, from: 0, frames });
        await breathe();
        rest.forEach((sound, c) => { for (let i = 0; i < frames; i += 1) sound[i] -= channels[c][i]; });
        await breathe();
        const peak = peakDb(channels);
        if (wanted.stemBits === 24 && peak !== null && peak > 0) warnings.push(`STEM_CLIPPED: ${label} goes ${peak.toFixed(1)} dB over full scale, which a 24-bit file cannot hold. Choose 32-bit float stems.`);
        await add('stem', label, fileOf(label), channels, wanted.stemBits, RATE, peak);
        done += 1 / panels.length;
      }
      const residualPeakDbfs = peakDb(rest);
      nullTest = {
        pass: residualPeakDbfs === null || residualPeakDbfs <= NULL_TEST_DB, residualPeakDbfs, thresholdDb: NULL_TEST_DB,
        residualRelativeDb: residualPeakDbfs === null || peakDbfs === null ? null : residualPeakDbfs - peakDbfs,
      };
      if (!nullTest.pass) warnings.push(`NULL_TEST_FAILED: together they differ from it by up to ${residualPeakDbfs?.toFixed(1)} dBFS`);
    }

    if (wanted.master) {
      const { label, rate, ...settings } = wanted.master;
      let rested = performance.now();
      const pace = (tell: (part: number, message: string) => void) => async (part: number): Promise<void> => {
        if (performance.now() - rested < STRETCH_MS) return;
        tell(part, '');
        await breathe();
        signal.throwIfAborted();
        rested = performance.now();
      };
      let input: readonly Float32Array[] = mixed;
      if (rate !== RATE) input = await resample(mixed, RATE, rate, pace(follow(0.25, `Making ${rate / 1000} kHz of it`)));
      const made = await makeMaster(input, rate, settings, pace(follow(0.5, 'Mastering')));
      const { targetLufs, ceilingDbtp, bitDepth } = settings;
      master = {
        preset: label, targetLufs, ceilingDbtp, input: made.input, output: { ...made.output, bitDepth, sampleRate: rate },
        gainReduction: made.gainReduction, dither: made.dither, warnings: made.warnings,
        resampled: rate === RATE ? null : { fromRate: RATE, toRate: rate, resampler: RESAMPLER },
      };
      warnings.push(...made.warnings.map(({ code, message }) => `${code}: ${message}`));
      const bits = bitDepth === 32 ? '32f' : `${bitDepth}-bit`;
      await add('master', 'Master', fileOf(`Master (${label} ${targetLufs} LUFS, ${bits}${rate === RATE ? '' : `, ${rate / 1000} kHz`})`), made.channels, bitDepth, rate, made.output.samplePeakDbfs);
    }
  }

  let sasplayInfo: { path: string; bytes: number; scenes: number; frames: number; large: boolean; transitions: number } | undefined;
  if (wanted.sasplay) {
    if (!makeSasplay) throw Error('Playable .sasplay song export is not configured on this host.');
    const song = await makeSasplay(plan, signal, (percent, message) => progress(((done + percent / 100) / whole) * 99, message || 'Building .sasplay song'));
    done += 1;
    const path = `${name}.sasplay`;
    if (alone) parts.push(song.bytes);
    else {
      let sum = 0;
      for (let at = 0; at < song.bytes.length; at += PIECE_BYTES) {
        await breathe();
        signal.throwIfAborted();
        sum = crc32(song.bytes.subarray(at, at + PIECE_BYTES), sum);
      }
      parts.push(zip.add(`${name}/${path}`, song.bytes.length, sum), new Blob([song.bytes]));
    }
    files.push({ kind: 'sasplay', label: 'Playable song', path, bitDepth: 16, sampleRate: RATE, peakDbfs: null });
    sasplayInfo = { path, bytes: song.bytes.byteLength, scenes: song.scenes, frames: song.frames, large: song.large, transitions: song.transitions };
    if (!needWav) frames = song.frames;
  }

  signal.throwIfAborted();
  if (!alone) parts.push(...zip.end());
  const mime = alone ? (wanted.sasplay ? 'application/vnd.sasplay' : 'audio/wav') : 'application/zip';
  return {
    name: alone ? files[0].path : `${name}.zip`, parts, type: mime,
    summary: {
      folder: '', files, lengthSeconds: frames / RATE, sampleRate: RATE, master, nullTest, monoContent: needWav ? mono : null, abletonBundle: null,
      metadataPath: null, staleStemsRendered: 0, warnings,
      ...(sasplayInfo ? { sasplay: sasplayInfo } : {}),
    } as ArrangementExportSummary,
  };
}

function download({ name, parts, type }: MadeExport): void {
  const url = URL.createObjectURL(new Blob(parts, { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const answer = (action: string, message: string, changes: Record<string, unknown>): SongExportAnswer => ({ success: true, action, message, changes, data: changes });
const refused = (action: string, error: string): SongExportAnswer => ({ success: false, action, error, message: error });

/** Read what is asked for, or say what is wrong with it. */
function readWanted(params: Readonly<Record<string, unknown>>): Wanted | string {
  const outputs = params.outputs ?? ['mix', 'master'];
  if (!Array.isArray(outputs) || !outputs.length) return 'Choose at least one thing to export.';
  if (outputs.some((one) => one !== 'mix' && one !== 'master' && one !== 'stems' && one !== 'sasplay')) return 'On Web an export is the Mix, a master, the stems, and a playable .sasplay song. Editable stems and the Ableton hand-off are in the desktop app.';
  const { tail = 'auto', bitDepth = 24, stemBitDepth = 32, sampleRate = RATE } = params;
  if (tail !== 'auto' && !(typeof tail === 'number' && tail >= 0 && tail <= 30)) return 'A fixed tail must be between 0 and 30 seconds.';
  if (bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) return 'bitDepth must be 16, 24 or 32 (float).';
  if (stemBitDepth !== 24 && stemBitDepth !== 32) return 'stemBitDepth must be 24 or 32 (float).';
  if (sampleRate !== 44100 && sampleRate !== 48000 && sampleRate !== 96000) return 'sampleRate must be one of 44100, 48000, 96000.';
  const { preset = params.targetLufs === undefined && params.ceilingDbtp === undefined ? 'streaming' : 'custom' } = params;
  if (preset !== 'streaming' && preset !== 'loud' && preset !== 'custom') return 'preset must be one of: streaming, loud, custom.';
  if (preset !== 'custom' && (params.targetLufs !== undefined || params.ceilingDbtp !== undefined)) return 'targetLufs and ceilingDbtp go with the preset "custom".';
  if (sampleRate !== RATE && !outputs.includes('master')) return 'sampleRate is the rate of the master. The Mix and the stems have 48 kHz.';
  const { targetLufs = PRESET_VALUES.streaming.targetLufs, ceilingDbtp = PRESET_VALUES.streaming.ceilingDbtp } = preset === 'custom' ? params : PRESET_VALUES[preset];
  if (typeof targetLufs !== 'number' || !(targetLufs >= -60 && targetLufs <= -1)) return 'Target loudness must be between −60 and −1 LUFS.';
  if (typeof ceilingDbtp !== 'number' || !(ceilingDbtp >= -20 && ceilingDbtp <= 0)) return 'True-peak ceiling must be between −20 and 0 dBTP.';
  const label = `${preset[0].toUpperCase()}${preset.slice(1)}`;
  return {
    mix: outputs.includes('mix'), stems: outputs.includes('stems'), stemBits: stemBitDepth, tail: tail === 'auto' ? null : tail,
    master: outputs.includes('master') ? { label, rate: sampleRate, targetLufs, ceilingDbtp, bitDepth } : null,
    sasplay: outputs.includes('sasplay'),
  };
}

/** One export at a time, followed by its job id. */
export class BrowserSongExport {
  private job: Job | null = null;

  constructor(
    private readonly render: typeof renderSong = renderSong,
    private readonly give: typeof download = download,
    private readonly plan: typeof planSong = planSong,
    private readonly makeSasplay?: MakeSasplay,
  ) {}

  runningId(): string | null {
    return this.job?.status === 'running' ? this.job.id : null;
  }

  begin(project: BrowserProjectState, catalog: SceneCatalog, bpm: number, params: Readonly<Record<string, unknown>>): SongExportAnswer {
    const action = 'arrangement_export';
    if (this.runningId()) return refused(action, 'An export is running already. Wait for it, or cancel it.');
    const wanted = readWanted(params);
    if (typeof wanted === 'string') return refused(action, wanted);
    const job: Job = { id: crypto.randomUUID(), status: 'running', progress: 0, message: 'Making the layers', stop: new AbortController() };
    this.job = job;
    const name = sanitizeFileBaseName(typeof params.name === 'string' ? params.name : undefined, 'song', '_');
    void this.make(job, name, wanted, () => this.plan(project, catalog, bpm, RATE), (plan, signal, progress) => {
      if (!this.makeSasplay) throw Error('Playable .sasplay song export is not configured on this host.');
      return this.makeSasplay(plan, signal, progress);
    });
    return answer(action, 'The export has started.', { jobId: job.id });
  }

  private async make(job: Job, name: string, wanted: Wanted, planned: () => SongPlan, makeSasplay?: MakeSasplay): Promise<void> {
    try {
      const plan = planned();
      const made = await makeExport(name, plan, wanted, job.stop.signal, (percent, message) => {
        job.progress = percent;
        job.message = message;
      }, this.render, makeSasplay);
      if (job.status !== 'running') return;
      this.give(made);
      job.summary = made.summary;
      job.status = 'completed';
    } catch (error) {
      if (job.status !== 'running') return;
      job.status = 'failed';
      job.error = toErrorMessage(error);
    }
  }

  cancel(jobId?: string): SongExportAnswer {
    const { job } = this;
    if (!job || job.status !== 'running' || (jobId && jobId !== job.id)) return refused('arrangement_export_cancel', 'No export is running.');
    job.status = 'cancelled';
    job.stop.abort();
    return answer('arrangement_export_cancel', 'The export is cancelled. Nothing was written.', { jobId: job.id });
  }

  has(name: string): boolean {
    return name === 'get_job_status' || name === 'wait_for_job';
  }

  /** Desktop's two job tools, for the dialog. An export says how it stands at once, so waiting for it is asking again. */
  async run(name: string, params: unknown): Promise<SongExportAnswer> {
    const jobId = params !== null && typeof params === 'object' && 'jobId' in params ? params.jobId : undefined;
    const { job } = this;
    if (!job || job.id !== jobId) return refused(name, 'There is no such job.');
    const error = job.status === 'cancelled' ? 'CANCELLED: the export was cancelled' : job.error;
    return answer(name, job.message, {
      jobId, status: job.status, progress: job.status === 'completed' ? 100 : Math.min(99, job.progress), progressMessage: job.message,
      ...(error ? { error } : {}), ...(job.summary ? { result: { success: true, changes: job.summary } } : {}),
    });
  }
}
