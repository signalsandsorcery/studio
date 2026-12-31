/**
 * S-877 (D-694, D-698 "play the stem like format at face value"): writes a `stempack/0` package (format 0.1.0, the
 * spec at sas-lab `stempack/SPEC.md`) from an arrangement export's mix and stems.
 *
 * A package is a folder: `manifest.json`, one continuous FLAC per stem under `stems/`, and the export's mix as the
 * fallback under `fallback/`. Everything is at 48 kHz (the format's one rate): a project at another rate is resampled
 * once, by the caller's `resample` (sas-audio-tool `convert --quality best`).
 *
 * Which stems: the export's panel stems, one per mix bus plus one per layer outside any bus. Those are what sum to the
 * mix (the export's own null test, Σ stems − mix ≤ −60 dB); the editable stems are each layer BEFORE its bus (no bus
 * level, pan or effects), so they would not play back as the mix and are not used.
 *
 * The timeline comes from the arrangement: the project tempo (constant), each section's meter and length, and the
 * pickup bars, all in frames at 48 kHz on the song's absolute grid (`frame(qn) = floor(qn × 60 × 48000 / bpm + 0.5)`,
 * the export contract's rule), so a section's frame count is within 1 frame of its nominal length (SPEC 6). The pickup
 * bars are the first bars of the first section (SPEC 4.2: bars `1 - pickupBars` to 0). Each arrangement section is one
 * stempack section played once (`plays: 1`, `loopable: false`): the face value. Everything rendered past the last bar
 * is the tail (`tailFrames`).
 *
 * D-570: everything that names an S&S concept (project, arrangement, instance, bus and layer ids, the export role) is
 * under `extensions.sas`; the core members are the format's own.
 *
 * Stem levels: a stem is stored as it rendered, 0 dB. A stem whose float render reaches full scale is stored 2^-k
 * lower (exact in float) with `gainDb` = +20·log10(2^k), so the face-value sum still equals the mix; the mix itself has
 * no gain member, so a mix at or over full scale is clamped and said (`MIX_CLIPPED`).
 */
import * as crypto from 'crypto';
import { retryOnBusySync } from '../../../shared/retry-fs';
import { clearAway } from '../clear-away';
import * as fs from 'fs';
import * as path from 'path';
import { FlacFileWriter } from './flac-encoder';
import { CHUNK_FRAMES, WavReader, nullTest, openWav } from './wav-stream';

export const STEMPACK_SCHEMA = 'stempack/0';
export const STEMPACK_FORMAT_VERSION = '0.1.0';
export const STEMPACK_RATE = 48_000;
/** The extension namespace this app writes (SPEC 13). */
export const STEMPACK_SAS_NAMESPACE = 'sas';
export const STEMPACK_EXPORTER = 'sas-app/stempack-export 1';
/** The export's null-test threshold (arrangement-export-plan `NULL_TEST_THRESHOLD_DB`). */
export const STEMPACK_NULL_THRESHOLD_DB = -60;

export type StempackRole = 'drums' | 'percussion' | 'bass' | 'harmony' | 'lead' | 'vocal' | 'fx' | 'ambience' | 'full' | `x-${string}`;

// ---------------------------------------------------------------------------------------------------------------
// Roles: the S&S layer role (export SPEC "Score": the 22 roles) or the panel, to the stempack role (SPEC 5.1)
// ---------------------------------------------------------------------------------------------------------------

/**
 * A layer's export role (`scoreRoleOf`, export SPEC "Score") → its stempack role. The NI Stems slot follows from the
 * stempack role (SPEC 5.1): drums/percussion → 1, bass → 2, vocal → 4, the rest → 3.
 */
export const STEMPACK_ROLE_OF_LAYER_ROLE: Readonly<Record<string, StempackRole>> = {
  drums: 'drums',
  kicks: 'drums',
  snares: 'drums',
  hats: 'drums',
  cymbals: 'drums',
  perc: 'percussion',
  bass: 'bass',
  '808s': 'bass',
  keys: 'harmony',
  pads: 'harmony',
  chords: 'harmony',
  strings: 'harmony',
  brass: 'harmony',
  winds: 'harmony',
  plucked: 'harmony',
  atmospheres: 'ambience',
  lead: 'lead',
  arp: 'lead',
  bells: 'lead',
  vocals: 'vocal',
  fx: 'fx',
};

/** A panel (the bus's or the layer's owning plugin) → the stempack role when the layers do not say one. */
export const STEMPACK_ROLE_OF_PANEL: Readonly<Record<string, StempackRole>> = {
  '@signalsandsorcery/drum-generator': 'drums',
  '@signalsandsorcery/bass-generator': 'bass',
  '@signalsandsorcery/pad-generator': 'harmony',
  '@signalsandsorcery/synth-generator': 'lead',
  '@signalsandsorcery/arp-generator': 'lead',
  '@signalsandsorcery/ensemble-generator': 'harmony',
  '@signalsandsorcery/instrument-generator': 'harmony',
  '@signalsandsorcery/loops': 'x-loops',
  '@signalsandsorcery/prompt2audio': 'x-prompt2audio',
  '@signalsandsorcery/stems': 'x-stems',
  '@signalsandsorcery/mix-assets': 'fx',
  '@signalsandsorcery/recorder': 'x-recording',
  '@signalsandsorcery/text2voice-generator': 'vocal',
  '@signalsandsorcery/synthv-generator': 'vocal',
  '@signalsandsorcery/freesound': 'fx',
};

/** No layer role and no known panel. */
export const STEMPACK_FALLBACK_ROLE: StempackRole = 'x-other';

/** One layer's stempack role: its own role, else its panel's, else {@link STEMPACK_FALLBACK_ROLE}. */
export function stempackRoleOfLayer(layerRole: string | null | undefined, panelId: string | null | undefined): StempackRole {
  return (layerRole ? STEMPACK_ROLE_OF_LAYER_ROLE[layerRole] : undefined) ?? (panelId ? STEMPACK_ROLE_OF_PANEL[panelId] : undefined) ?? STEMPACK_FALLBACK_ROLE;
}

/**
 * A bus stem's role: the one stempack role all its layers map to (by their own roles), else the bus panel's, else
 * {@link STEMPACK_FALLBACK_ROLE}. Layers without a role do not vote.
 */
export function stempackRoleOfBus(layerRoles: ReadonlyArray<string | null | undefined>, panelId: string | null | undefined): StempackRole {
  const voted = new Set<StempackRole>();
  for (const r of layerRoles) {
    const m = r ? STEMPACK_ROLE_OF_LAYER_ROLE[r] : undefined;
    if (m) voted.add(m);
  }
  if (voted.size === 1) return [...voted][0];
  return (panelId ? STEMPACK_ROLE_OF_PANEL[panelId] : undefined) ?? STEMPACK_FALLBACK_ROLE;
}

// ---------------------------------------------------------------------------------------------------------------
// The timeline
// ---------------------------------------------------------------------------------------------------------------

export interface StempackSectionInput {
  /** The S&S instance id (kept under extensions.sas). */
  instanceId: string;
  label: string;
  lengthBars: number;
  meter: { num: number; den: number };
  /** The scene it plays (kept under extensions.sas). */
  sceneId?: string;
}

export interface StempackTimelineInput {
  bpm: number;
  pickupBars: number;
  sections: ReadonlyArray<StempackSectionInput>;
}

export interface StempackTimeline {
  sampleRate: 48000;
  tempo: Array<{ atBar: number; bpm: number }>;
  meters: Array<{ atBar: number; num: number; den: number }>;
  pickupBars: number;
  tailFrames: number;
}

export interface StempackSection {
  id: string;
  label: string;
  bars: number;
  frames: number;
  plays: 1;
  loopable: false;
  extensions: { sas: { instanceId: string; sceneId?: string; startFrame: number } };
}

/** `"4/4"` → `{num: 4, den: 4}` (the catalog's meter string); a bad one reads 4/4. */
export function parseMeter(meter: string): { num: number; den: number } {
  const m = /^(\d+)\/(\d+)$/.exec(meter.trim());
  const num = m ? Number(m[1]) : 4;
  const den = m ? Number(m[2]) : 4;
  return num >= 1 && den >= 1 ? { num, den } : { num: 4, den: 4 };
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A free text → a unique stempack id (SPEC 3: `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`). */
export function makeIdMinter(fallback: string): (text: string) => string {
  const used = new Set<string>();
  return (text: string): string => {
    let base = text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').replace(/-+$/, '').slice(0, 56);
    if (!ID_RE.test(base)) base = fallback;
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    return id;
  };
}

/** S-877 F4: the name every new arrangement gets (core-arrangement-doc.ts), which says nothing about the song. */
export const DEFAULT_ARRANGEMENT_NAME = 'Arrangement';

/**
 * S-877 F4: the package's `title`: the arrangement's name, unless it is the default one ("Arrangement"); then the
 * project's name; then "Untitled".
 */
export function stempackTitleOf(arrangementName: string | null | undefined, projectName: string | null | undefined): string {
  const arr = (arrangementName ?? '').trim();
  if (arr !== '' && arr !== DEFAULT_ARRANGEMENT_NAME) return arr;
  const project = (projectName ?? '').trim();
  return project !== '' ? project : 'Untitled';
}

/**
 * S-877 F5: the stems' labels, unique within the package. A label two or more stems share gets its stem's scene
 * as a suffix ("Drums (Verse)", the rule the unbussed stems' labels already follow); one still shared after that
 * (no scene, or one scene twice) gets a number ("Drums (Verse) 2"). Unshared labels are kept as they are.
 */
export function uniqueStemLabels(stems: ReadonlyArray<{ label: string; scene?: string | null }>): string[] {
  const count = new Map<string, number>();
  for (const s of stems) count.set(s.label, (count.get(s.label) ?? 0) + 1);
  const scened = stems.map((s) => ((count.get(s.label) ?? 0) > 1 && s.scene && !s.label.endsWith(`(${s.scene})`) ? `${s.label} (${s.scene})` : s.label));
  const taken = new Set<string>();
  return scened.map((l) => {
    let out = l;
    for (let n = 2; taken.has(out); n++) out = `${l} ${n}`;
    taken.add(out);
    return out;
  });
}

/** The song grid at 48 kHz: frame of a quarter-note position from the song start (export SPEC "Timing"). */
export function frameOfQn(qn: number, bpm: number): number {
  return Math.floor((qn * 60 * STEMPACK_RATE) / bpm + 0.5);
}

/**
 * The manifest's timeline and sections from the arrangement (pure). `tailFrames` is 0 here: the caller sets it from
 * the rendered length. Refuses what the format cannot carry (no section, a tempo out of range, a meter it lacks).
 */
export function stempackTimeline(input: StempackTimelineInput): { timeline: StempackTimeline; sections: StempackSection[]; timelineFrames: number } {
  const { bpm } = input;
  if (!(bpm > 0 && bpm <= 999)) throw new StempackError('STEMPACK_TEMPO', `The tempo ${bpm} bpm is outside the stem package's range (0, 999].`);
  const sections = input.sections.filter((s) => s.lengthBars > 0);
  if (sections.length === 0) throw new StempackError('STEMPACK_EMPTY', 'The arrangement has no section with bars, so there is nothing to package.');
  const pickup = Math.max(0, Math.floor(input.pickupBars));
  const mint = makeIdMinter('section');
  const out: StempackSection[] = [];
  const meters: StempackTimeline['meters'] = [];
  let qn = 0;
  let bar = 1 - pickup;
  sections.forEach((s, i) => {
    const { num, den } = s.meter;
    if (!(num >= 1 && num <= 64) || ![1, 2, 4, 8, 16, 32].includes(den)) {
      throw new StempackError('STEMPACK_METER', `Section "${s.label}" is in ${num}/${den}, which the stem package cannot carry.`);
    }
    const bars = s.lengthBars + (i === 0 ? pickup : 0);
    const qnPerBar = (num * 4) / den;
    const startFrame = frameOfQn(qn, bpm);
    qn += bars * qnPerBar;
    const frames = frameOfQn(qn, bpm) - startFrame;
    const last = meters[meters.length - 1];
    if (!last || last.num !== num || last.den !== den) meters.push({ atBar: bar, num, den });
    out.push({
      id: mint(s.label),
      label: s.label,
      bars,
      frames,
      plays: 1,
      loopable: false,
      extensions: { sas: { instanceId: s.instanceId, ...(s.sceneId ? { sceneId: s.sceneId } : {}), startFrame } },
    });
    bar += bars;
  });
  return {
    timeline: { sampleRate: STEMPACK_RATE, tempo: [{ atBar: 1 - pickup, bpm }], meters, pickupBars: pickup, tailFrames: 0 },
    sections: out,
    timelineFrames: frameOfQn(qn, bpm),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The manifest's cross-member rules (the reference validator's, those an exporter can break)
// ---------------------------------------------------------------------------------------------------------------

export interface StempackManifest {
  schema: 'stempack/0';
  formatVersion: string;
  title?: string;
  timeline: StempackTimeline;
  stems: Array<{
    id: string;
    label?: string;
    role: StempackRole;
    channels: 1 | 2;
    gainDb: number;
    defaultOn: boolean;
    source: { file: string; codec: 'flac'; frames: number };
    extensions?: Record<string, unknown>;
  }>;
  sections: StempackSection[];
  files: Array<{ path: string; sha256: string; bytes: number }>;
  fallback: { equals: 'defaults'; mixes: Array<{ file: string; codec: 'flac'; frames: number }> };
  rights?: { owner?: string };
  extensions: Record<string, unknown>;
}

/**
 * SPEC 4 to 9's cross-member rules this exporter could break (the JSON Schema checks the structure): unique ids, the
 * tempo and meter maps on the first bar and on section starts, the pickup inside the first section, each section's
 * grid, every source and mix at the render length, and every named file listed. `CODE at /pointer: message`, as the
 * reference validator prints; empty when none.
 */
export function stempackCrossMemberErrors(m: StempackManifest): string[] {
  const errors: string[] = [];
  const e = (code: string, at: string, msg: string): number => errors.push(`${code} at ${at}: ${msg}`);
  if (m.timeline.sampleRate !== STEMPACK_RATE) e('E_SAMPLE_RATE', '/timeline/sampleRate', `${m.timeline.sampleRate}`);
  const dup = (list: Array<{ id: string }>, at: string): void => {
    const seen = new Set<string>();
    list.forEach((x, i) => {
      if (seen.has(x.id)) e('E_DUPLICATE_ID', `${at}/${i}/id`, x.id);
      seen.add(x.id);
    });
  };
  dup(m.stems, '/stems');
  dup(m.sections, '/sections');
  const pickup = m.timeline.pickupBars;
  const first = 1 - pickup;
  // first bar of each section's (single) play
  const starts: number[] = [];
  let bar = first;
  for (const s of m.sections) {
    starts.push(bar);
    bar += s.bars * s.plays;
  }
  for (const key of ['tempo', 'meters'] as const) {
    const list = m.timeline[key] as Array<{ atBar: number }>;
    list.forEach((x, i) => {
      if (i === 0 && x.atBar !== first) e('E_ORDER', `/timeline/${key}/0/atBar`, `must be ${first}`);
      if (i > 0 && x.atBar <= list[i - 1].atBar) e('E_ORDER', `/timeline/${key}/${i}/atBar`, 'must increase');
      if (!starts.includes(x.atBar)) e('E_TEMPO_PLACEMENT', `/timeline/${key}/${i}/atBar`, `bar ${x.atBar} is not a section start`);
    });
  }
  if (m.sections.length > 0 && pickup >= m.sections[0].bars * m.sections[0].plays) e('E_PICKUP', '/timeline/pickupBars', 'does not fit in the first section');
  const tempoAt = (b: number): number => [...m.timeline.tempo].reverse().find((t) => t.atBar <= b)?.bpm ?? m.timeline.tempo[0].bpm;
  const meterAt = (b: number): { num: number; den: number } => [...m.timeline.meters].reverse().find((t) => t.atBar <= b) ?? m.timeline.meters[0];
  let timelineFrames = 0;
  m.sections.forEach((s, i) => {
    const { num, den } = meterAt(starts[i]);
    const nominal = Math.floor((s.bars * ((num * 4) / den) * 60 * STEMPACK_RATE) / tempoAt(starts[i]) + 0.5);
    if (Math.abs(s.frames - nominal) > 1) e('E_SECTION_GRID', `/sections/${i}/frames`, `${s.frames} vs nominal ${nominal}`);
    if (s.plays > 1 && !s.loopable) e('E_ONE_SHOT_REPEAT', `/sections/${i}/plays`, `${s.plays}`);
    timelineFrames += s.frames * s.plays;
  });
  const render = timelineFrames + m.timeline.tailFrames;
  if (m.timeline.tailFrames < 0) e('E_RANGE', '/timeline/tailFrames', `${m.timeline.tailFrames}`);
  const listed = new Set(m.files.map((f) => f.path));
  if (listed.size !== m.files.length) e('E_DUPLICATE_FILE', '/files', 'a path is listed twice');
  m.stems.forEach((s, i) => {
    if (s.source.frames !== render) e('E_FRAMES_MISMATCH', `/stems/${i}/source/frames`, `${s.source.frames} vs render length ${render}`);
    if (!listed.has(s.source.file)) e('E_UNKNOWN_FILE', `/stems/${i}/source/file`, s.source.file);
  });
  if (m.fallback.mixes.length === 0) e('E_RANGE', '/fallback/mixes', 'empty');
  m.fallback.mixes.forEach((x, i) => {
    if (x.frames !== render) e('E_FRAMES_MISMATCH', `/fallback/mixes/${i}/frames`, `${x.frames} vs render length ${render}`);
    if (!listed.has(x.file)) e('E_UNKNOWN_FILE', `/fallback/mixes/${i}/file`, x.file);
  });
  return errors;
}

// ---------------------------------------------------------------------------------------------------------------
// The writer
// ---------------------------------------------------------------------------------------------------------------

export class StempackError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`);
  }
}

export interface StempackStemInput {
  wavPath: string;
  label: string;
  role: StempackRole;
  /** S-877 F5: the stem's scene name, the suffix that tells two stems of one label apart ("Drums (Verse)"). */
  scene?: string | null;
  /** Kept under the stem's extensions.sas (bus key, layer keys, the layer roles). */
  sas?: Record<string, unknown>;
}

export interface WriteStempackInput {
  /** The package folder to make (it must not exist yet). */
  folder: string;
  title?: string;
  mixWav: string;
  stems: ReadonlyArray<StempackStemInput>;
  timeline: StempackTimelineInput;
  /** The project's author, when it has one (`rights.owner`); omitted otherwise. */
  owner?: string | null;
  /** Kept as the manifest's extensions.sas (project and arrangement ids). */
  sas: Record<string, unknown>;
  /** Resample a float WAV to `rate` (only called when the render is not at 48 kHz). */
  resample?: (input: string, output: string, rate: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /**
   * `fraction` of the package written [0, 1], moving per stem; `phase` (S-877 F6) is `encode` while the stems and
   * the mix are resampled and encoded, `package` while the package is checked, hashed and its manifest written.
   */
  onProgress?: (fraction: number, what: string, phase: StempackPhase) => void;
}

/** S-877 F6: what the package writer is doing (the export's cancel reply names it). */
export type StempackPhase = 'encode' | 'package';

/** S-877 F6: one file of the package as the export reports it (`files[]`). */
export interface StempackFileReport {
  kind: 'stempack-manifest' | 'stempack-stem' | 'stempack-mix';
  label: string;
  /** Absolute. */
  path: string;
  /** 24 for a FLAC, null for the manifest. */
  bitDepth: number | null;
  /** 48000 for a FLAC, null for the manifest. */
  sampleRate: number | null;
  /** The stored file's sample peak (dBFS) of a stem; null for the mix (not measured) and the manifest. */
  peakDbfs: number | null;
}

export interface StempackResult {
  folder: string;
  manifestPath: string;
  manifest: StempackManifest;
  /** Frames of every stem and the mix (the render length) at 48 kHz. */
  frames: number;
  sourceSampleRate: number;
  resampled: boolean;
  nullTest: { pass: boolean; residualPeakDbfs: number; thresholdDb: number };
  warnings: string[];
  /** S-877 F6: every file of the package (the manifest first, then the stems and the mix). */
  files: StempackFileReport[];
}

const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r));
const FULL_SCALE_MAX = 1 - 2 ** -23;

async function sha256Of(file: string): Promise<{ sha256: string; bytes: number }> {
  const h = crypto.createHash('sha256');
  let bytes = 0;
  await new Promise<void>((res, rej) => {
    fs.createReadStream(file)
      .on('data', (b: Buffer | string) => {
        const buf = typeof b === 'string' ? Buffer.from(b) : b;
        bytes += buf.length;
        h.update(buf);
      })
      .on('end', () => res())
      .on('error', rej);
  });
  return { sha256: h.digest('hex'), bytes };
}

async function peakOf(file: string, signal?: AbortSignal): Promise<number> {
  const r = new WavReader(file);
  try {
    let peak = 0;
    for (let start = 0; start < r.info.frames; start += CHUNK_FRAMES) {
      if (signal?.aborted) throw new StempackError('CANCELLED', 'the export was cancelled');
      const x = r.read(start, CHUNK_FRAMES);
      for (let i = 0; i < x.length; i++) {
        const a = Math.abs(x[i]);
        if (a > peak) peak = a;
      }
      await yieldNow();
    }
    return peak;
  } finally {
    r.close();
  }
}

/** One WAV → one FLAC of exactly `frames` frames (silence past the WAV's end), scaled by `scale`. */
async function encode(wav: string, flac: string, frames: number, scale: number, signal?: AbortSignal): Promise<{ clipped: number }> {
  const r = new WavReader(wav);
  const w = new FlacFileWriter(flac, { sampleRate: STEMPACK_RATE, channels: r.info.channels, totalFrames: frames });
  try {
    for (let start = 0; start < Math.min(frames, r.info.frames); start += CHUNK_FRAMES) {
      if (signal?.aborted) throw new StempackError('CANCELLED', 'the export was cancelled');
      const x = r.read(start, Math.min(CHUNK_FRAMES, frames - start));
      if (scale !== 1) for (let i = 0; i < x.length; i++) x[i] *= scale;
      w.write(x);
      await yieldNow();
    }
    return { clipped: w.close().clippedSamples };
  } catch (err) {
    w.abandon();
    throw err;
  } finally {
    r.close();
  }
}

/**
 * Write the package. On any failure (or a cancel) the folder it made is removed and the error is thrown
 * ({@link StempackError} with its code, or the cause).
 */
export async function writeStempack(input: WriteStempackInput): Promise<StempackResult> {
  const { folder, signal } = input;
  const progress = input.onProgress ?? ((): void => undefined);
  if (input.stems.length === 0) throw new StempackError('STEMPACK_EMPTY', 'The export has no stems to package.');
  const { timeline, sections, timelineFrames } = stempackTimeline(input.timeline);
  fs.mkdirSync(folder); // fails when it exists: never into someone else's folder
  const warnings: string[] = [];
  try {
    fs.mkdirSync(path.join(folder, 'stems'));
    fs.mkdirSync(path.join(folder, 'fallback'));
    const sources = [input.mixWav, ...input.stems.map((s) => s.wavPath)];
    const infos = sources.map((p) => openWav(p));
    const rate = infos[0].sampleRate;
    for (const [i, info] of infos.entries()) {
      if (info.sampleRate !== rate) throw new StempackError('STEMPACK_SOURCE', `${path.basename(sources[i])} is at ${info.sampleRate} Hz, the mix at ${rate} Hz.`);
      if (info.channels < 1 || info.channels > 2) throw new StempackError('STEMPACK_SOURCE', `${path.basename(sources[i])} has ${info.channels} channels (a stem has 1 or 2).`);
    }
    if (infos[0].channels !== 2) throw new StempackError('STEMPACK_SOURCE', `the mix has ${infos[0].channels} channel(s); the fallback mix is stereo.`);

    // the export's own null test, on the renders as made: the fallback says it equals the stems at their defaults
    progress(0.02, 'Checking that the stems sum to the mix', 'package');
    const nt = nullTest(input.stems.map((s) => s.wavPath), input.mixWav, STEMPACK_NULL_THRESHOLD_DB);
    if (!nt.pass) warnings.push(`STEMPACK_NULL_TEST_FAILED: Σ stems − Mix peaks at ${nt.residualPeakDbfs.toFixed(1)} dBFS (threshold ${STEMPACK_NULL_THRESHOLD_DB} dB); the package's fallback mix is not exactly its stems.`);
    if (nt.mismatches.length > 0) warnings.push(`STEMPACK_SOURCE_LENGTHS: ${nt.mismatches.join('; ')}`);

    // 48 kHz: resampled once, into the package's scratch folder (removed below)
    let work = sources;
    const scratch = path.join(folder, '.resample');
    if (rate !== STEMPACK_RATE) {
      if (!input.resample) throw new StempackError('STEMPACK_RESAMPLE', `The project renders at ${rate} Hz and no resampler is available (sas-audio-tool).`);
      fs.mkdirSync(scratch);
      work = [];
      for (const [i, src] of sources.entries()) {
        progress(0.05 + (0.25 * i) / sources.length, `Resampling to 48 kHz (${i + 1}/${sources.length})`, 'encode');
        const out = path.join(scratch, `${i}.wav`);
        await input.resample(src, out, STEMPACK_RATE, signal);
        if (signal?.aborted) throw new StempackError('CANCELLED', 'the export was cancelled');
        work.push(out);
      }
    }
    const workInfos = work.map((p) => openWav(p));
    const longest = Math.max(...workInfos.map((i) => i.frames));
    const shortest = Math.min(...workInfos.map((i) => i.frames));
    if (longest - shortest > 1 && rate === STEMPACK_RATE) warnings.push(`STEMPACK_PADDED: the renders differ in length by ${longest - shortest} frames; the shorter ones end in silence.`);
    if (longest < timelineFrames) warnings.push(`STEMPACK_PADDED: the render (${longest} frames) is shorter than the arrangement (${timelineFrames}); its end is silence.`);
    const frames = Math.max(longest, timelineFrames);
    timeline.tailFrames = frames - timelineFrames;

    const files: StempackManifest['files'] = [];
    const mint = makeIdMinter('stem');
    const stems: StempackManifest['stems'] = [];
    const total = input.stems.length + 1;
    // F5: ids are minted from the labels as rendered ("drums", "drums-2"); the labels shown are made unique
    const labels = uniqueStemLabels(input.stems);
    const report: StempackFileReport[] = [];
    for (const [i, s] of input.stems.entries()) {
      const id = mint(s.label);
      const label = labels[i];
      const src = work[i + 1];
      const peak = await peakOf(src, signal);
      // headroom: 2^-k (exact), so a float stem over full scale is stored whole and played back at +k·6.02 dB
      let k = 0;
      while (peak * 2 ** -k > FULL_SCALE_MAX && k < 3) k++;
      const rel = `stems/${id}.flac`;
      progress(0.3 + (0.65 * i) / total, `Encoding ${label}`, 'encode');
      const { clipped } = await encode(src, path.join(folder, rel), frames, 2 ** -k, signal);
      report.push({ kind: 'stempack-stem', label, path: path.join(folder, rel), bitDepth: 24, sampleRate: STEMPACK_RATE, peakDbfs: peak > 0 ? Math.round(2000 * Math.log10(Math.min(FULL_SCALE_MAX, peak * 2 ** -k))) / 100 : null });
      if (clipped > 0) warnings.push(`STEMPACK_STEM_CLIPPED: ${label} peaks at ${(20 * Math.log10(peak)).toFixed(1)} dBFS; ${clipped} sample(s) were clamped.`);
      files.push({ path: rel, ...(await sha256Of(path.join(folder, rel))) });
      stems.push({
        id,
        label,
        role: s.role,
        channels: workInfos[i + 1].channels as 1 | 2,
        gainDb: k === 0 ? 0 : 20 * Math.log10(2 ** k),
        defaultOn: true,
        source: { file: rel, codec: 'flac', frames },
        ...(s.sas ? { extensions: { [STEMPACK_SAS_NAMESPACE]: s.sas } } : {}),
      });
    }
    progress(0.95, 'Encoding the mix', 'encode');
    const mixRel = 'fallback/mix.flac';
    const mixClip = await encode(work[0], path.join(folder, mixRel), frames, 1, signal);
    if (mixClip.clipped > 0) warnings.push(`MIX_CLIPPED: the mix reaches full scale; ${mixClip.clipped} sample(s) of the fallback mix were clamped (the stems are whole).`);
    report.push({ kind: 'stempack-mix', label: 'Mix (fallback)', path: path.join(folder, mixRel), bitDepth: 24, sampleRate: STEMPACK_RATE, peakDbfs: null });
    progress(0.97, 'Writing the stem package', 'package');
    files.push({ path: mixRel, ...(await sha256Of(path.join(folder, mixRel))) });
    await clearAway([scratch]);

    const owner = typeof input.owner === 'string' && input.owner.trim() !== '' ? input.owner.trim() : null;
    const manifest: StempackManifest = {
      schema: STEMPACK_SCHEMA,
      formatVersion: STEMPACK_FORMAT_VERSION,
      ...(input.title ? { title: input.title } : {}),
      timeline,
      stems,
      sections,
      files,
      fallback: { equals: 'defaults', mixes: [{ file: mixRel, codec: 'flac', frames }] },
      ...(owner ? { rights: { owner } } : {}),
      extensions: {
        [STEMPACK_SAS_NAMESPACE]: {
          ...input.sas,
          exporter: STEMPACK_EXPORTER,
          sourceSampleRate: rate,
          nullTest: { pass: nt.pass, residualPeakDbfs: Number.isFinite(nt.residualPeakDbfs) ? Math.round(nt.residualPeakDbfs * 100) / 100 : null, thresholdDb: STEMPACK_NULL_THRESHOLD_DB },
        },
      },
    };
    const errors = stempackCrossMemberErrors(manifest);
    if (errors.length > 0) throw new StempackError('STEMPACK_INVALID', `the manifest breaks the format: ${errors.join('; ')}`);
    const manifestPath = path.join(folder, 'manifest.json');
    fs.writeFileSync(`${manifestPath}.tmp`, `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
    retryOnBusySync(() => fs.renameSync(`${manifestPath}.tmp`, manifestPath));
    progress(1, 'Stem package written', 'package');
    return {
      folder,
      manifestPath,
      manifest,
      frames,
      sourceSampleRate: rate,
      resampled: rate !== STEMPACK_RATE,
      nullTest: { pass: nt.pass, residualPeakDbfs: nt.residualPeakDbfs, thresholdDb: STEMPACK_NULL_THRESHOLD_DB },
      warnings,
      files: [{ kind: 'stempack-manifest', label: 'Stem package manifest', path: manifestPath, bitDepth: null, sampleRate: null, peakDbfs: null }, ...report],
    };
  } catch (err) {
    await clearAway([folder]);
    throw err;
  }
}
