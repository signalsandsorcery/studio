/**
 * S-550 slice A4 (note §2, §3; ADR 0012 D4): stage A's plan. From the snapshot (a ReadonlyLegacyStore over the TEMP
 * copy), the Edit copy's meaning (`edit-json/1`, from the core's one Edit reader) and the clone pass's outcomes, it
 * builds `convert-plan/1`: the header, the ordered intents in the core's vocabulary with the placeholders stage B
 * resolves ($file, $audioClip, $external, $faderCurve), `legacyIds` (T15), `protectedRoots` (red team B1), plus
 * `files.json`, `blobs/<sha>.bin` and `report.json` (hashes only, R2-N1).
 *
 * What this build carries and what it reports (the note's §2, against ADR 0012 *Divergences*):
 *   - carried: project tempo and meter; scenes (filtered, S1) with name, length, meter, meta (META_REGISTRY), chords
 *     and key, transition kind (endpoints remapped); panel buses (level, mute, solo); MIDI tracks (notes, level by the
 *     slider law, pan, mute and solo EXACTLY (D-392), role, meta incl. app.owner); the instrument and external FX by
 *     v1's own decision (S3) with state from the freeze snapshot, then the Edit, then the DB (C3, S2); audio and sample
 *     tracks as ONE audio clip of the cloned file each, played once per scene loop as v1 does (S14, S-615: never tiled);
 *     the volume lane (S-627, volume-lanes.ts): `$derivedFaderCurve` for an Animate fade v1 pushed and nobody edited
 *     since (#29 A2), else `$faderCurve` (the user's);
 *   - a frozen MIDI track's freeze (S-677, freeze-carry.ts): `convert.freeze` with its v1 stem and clip gain, after
 *     every track intent (stage B makes the core's freeze swap of it); a stem that cannot be carried leaves it live (D-455);
 *   - a track's alternative group as the core's typed `altGroupId` / `altOrder` (S-674);
 *   - reported, not carried: what §2 lists as not carried, plus what stage B refuses today (arrangements, entity
 *     data: blob-valued entity.setData; ADR 0012 Divergence 4), pan and plugin parameter automation (§2.6, D-436),
 *     The legacy engine built-ins the core does not model, sampler sounds (S-559), Dry/Wet (S-539).
 *
 * Pure apart from reading the store (SELECTs on the temp copy) and the edit.json value it is handed. No DB writer, no
 * engine, no capture, no export/import (T2).
 */

import { createHash } from 'crypto';
import * as path from 'path';
import { clampEngineBpm } from '../../../shared/utils/bpm-clamp';
import { isTempoInRange } from '../../../shared/constants/tempo-range';
import { sliderToDb } from '../../../shared/utils/volume-conversion';
import { coreChordsFromLegacy, coreKeyFromLegacy, kindIntent, type LegacyChordEntry } from '../core-chords';
import { TICKS_PER_QUARTER, type CoreChords, type CoreKey, type CoreMeter } from '../core-document';
import { mapLegacyPanelKey, undoClassFor, wrapForKey } from '../core-entity-keys';
import { loadArrangementFrom } from '../arranger/arrangement-doc-rows';
import { remapArrangementDoc, remapArrangementScopedEntry } from '../arranger/arrangement-remap';
import type { ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { META_REGISTRY, metaPatchIntent } from '../core-meta';
import type { CloneOutcome, CloneRequest } from './clone-pass';
import { canonicalJson, emptyScanReport, remapDeep, RemapKeyCollision, RemapTable, type ScanReport } from './id-remap';
import { decideInstrument, editPluginIdentifier, type EditJsonPlugin, type InstrumentClassifierView } from './instrument-decision';
import type { ReadonlyLegacyStore } from './readonly-store';
import { classifyPresetState, classifyRawStateText, classifySnapshotState, type StateEncoding } from './legacy-state-encodings';
import { DEFAULT_HOST_MIX, hostMixOf, ppm } from '../plugin-host-mix';
import { duckerSlot, motionSlot } from './bus-dsp';
import { drumRoleHonorsNoteOff } from '../../../music-engine/constants/instrument-classification';
import { planOffload } from './data-offload';
import { BUILTIN_DISPLAY_NAMES, builtinSlot, SAS_NON_FX_TYPES } from './legacy-builtins';
import { panelBusLabel } from '../../../shared/utils/panel-bus-label';
import { LOOPS_PLUGIN_ID } from '../loops-plugin-id';
import { reRootSamplePath } from '../sample-path-reroot';
import { ANIMATE_KEY, ANIMATE_PLUGIN_ID, ANIMATE_PUSH_STATE_KEY } from '../animate-compiler';
import { FREEZE_CARRIED, FREEZE_GAIN_DIFFERS, FREEZE_INACTIVE, FREEZE_LIVE, FREEZE_NOT_SYNTH, FREEZE_PLACEMENT, FREEZE_STEM_NOT_CARRIED, freezeIntent, frozenAtOf, V1_FREEZE_HASH, v1ClipGain, type FreezeCarry, type V1FreezeRow } from './freeze-carry';
import { classifyLane, lanePlaceholder, LANE_EDITED_AFTER_PUSH, LANE_FADE_WITHOUT_PUSH_STATE, parseAnimateBlob, parsePushState, readVolumeLane, sceneShape, type SceneAnimate } from './volume-lanes';

export const PLAN_SCHEMA = 'convert-plan/1';
export const STAGE_A_REPORT_SCHEMA = 'convert-report-stage-a/1';
/** ADR 0012 D4 / S3 bound: at most 64 tiles per clip are made. */
export const DEFAULT_TEMPO = 120;
export const D453_FORMATS: readonly string[] = ['mp3', 'flac', 'ogg', 'caf'];
export const NATIVE_FORMATS: readonly string[] = ['wav', 'rf64', 'aif', 'aiff', 'aifc'];
const FURNITURE_TYPES: readonly string[] = ['volume', 'level', 'levelmeter', 'volumeandpan'];

export interface Intent {
  command: string;
  params: Record<string, unknown>;
}

export interface ConvertPlan {
  schema: typeof PLAN_SCHEMA;
  runId: string;
  snapshotSha: string;
  project: { id: string; name: string };
  intents: Intent[];
  legacyIds: string[];
  protectedRoots: string[];
  /** Round 3 (D28): the package's side files, in order; absent = none. */
  sideFiles?: SideFile[];
}

/** Round 3 side files: the wire's own requests, without ifSha or delete (the copy starts with none). */
export type SideFile =
  | { method: 'journal.put'; params: { body: string } }
  | { method: 'pluginData.put'; params: { pluginId: string; scope: 'arrangement'; scopeId: string; key: string; value: unknown } };

/** Round 3 bound: at most this many side files. */
export const SIDE_FILES_MAX = 4096;

/** `arrangement.insert {arrangementId, doc: $arrangementDoc}`: exactly these params (no log), never in a batch. */
export function arrangementInsertIntent(arrangementId: string, docSha: string): Intent {
  return { command: 'arrangement.insert', params: { arrangementId, doc: { $arrangementDoc: docSha } } };
}

/**
 * S-680 part 2 (a core ask, not served yet): `convert.putData {value: $data}`, top level, before any value naming its
 * ref: stage B stores the value (`entity_data::check_value`, D27's caps) as `data/<sha>.json` and knows the ref, as the
 * live core's `data.put` does, so a later entity.setData value may name it (S-655's field blobs).
 */
export const PLAN_DATA_PUT = 'convert.putData';
export function dataPutIntent(valueSha: string): Intent {
  return { command: PLAN_DATA_PUT, params: { value: { $data: valueSha } } };
}
/** D27's one-value cap (sas-model entity_data::caps::VALUE_BYTES). */
export const DATA_VALUE_MAX_BYTES = 1 << 20;
export const DATA_OVER_LIMIT = "panel values over the 1 MiB a value holds (dropped by the copy until the core stores their parts)";

/** `entity.setData {target, key, ref: $data, undo}` (no blobs, no ids: stage B fills them), never in a batch. */
export function setDataIntent(target: Record<string, unknown>, key: string, valueSha: string, undo: boolean): Intent {
  return { command: 'entity.setData', params: { target, key, ref: { $data: valueSha }, undo } };
}

export interface EditJsonPluginFull extends EditJsonPlugin {
  state: null | { text: string } | { blob: string; bytes: number; sha256: string };
  curves: Array<{ attrs: Record<string, unknown>; points: Array<{ attrs: Record<string, unknown> }> }>;
  /** Direct children the schema does not name (S-559: a sampler's SOUNDs, in document order). */
  other?: Array<{ name: string; attrs: Record<string, unknown> }>;
}

/** S-559: a sampler's SOUND children (edit-json/1 `other`, name SOUND), in document order. */
export function samplerSounds(p: EditJsonPlugin): Array<Record<string, unknown>> {
  const other = (p as EditJsonPluginFull).other ?? [];
  return other.filter((o) => o && o.name === 'SOUND').map((o) => o.attrs ?? {});
}

/**
 * S-559: every sampler sound file the Edit copy names (each distinct `source` once), for the second clone pass, which
 * runs after B0 (the Edit's meaning comes from the core's one reader). Only absolute paths: anything else is reported
 * by the zone step. The clone pass copies them read-only into <tmp>/files (D-452).
 */
export function collectZoneRequests(edit: EditJson | null, opts: { userData?: string | null } = {}): CloneRequest[] {
  const seen = new Set<string>();
  const out: CloneRequest[] = [];
  for (const t of edit?.tracks ?? []) {
    for (const p of t.plugins) {
      if (attrStr(p.attrs, 'type') !== 'sampler') continue;
      for (const snd of samplerSounds(p)) {
        const src = typeof snd.source === 'string' ? snd.source : '';
        if (!isSoundFilePath(src) || seen.has(src)) continue;
        seen.add(src);
        out.push({ key: `zone:${src}`, source: soundSource(src, opts.userData) });
      }
    }
  }
  return out;
}

/** A stored sound's absolute path, of this computer or of the one the project came from (a Windows one included). */
function isSoundFilePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

/** Where a stored sound is read: as stored, else under this computer's own sample folders, as v1's re-arm finds it. */
function soundSource(stored: string, userData: string | null | undefined): string {
  return userData ? reRootSamplePath(stored, userData) : stored;
}

export interface EditJsonTrack {
  index: number;
  parent: number | null;
  element: string;
  attrs: Record<string, unknown>;
  plugins: EditJsonPluginFull[];
  /** S-615: the track's AUDIOCLIPs (attrs only); WAVECLIPs ride in `other`. */
  audioClips?: Array<{ attrs: Record<string, unknown> }>;
  other?: Array<{ name: string; attrs: Record<string, unknown> }>;
}

/** S-615: the stage-A difference a looped v1 audio clip is reported under (never refused, D-403). */
export const LOOP_NOT_CARRIED = 'audio clip loop not carried: plays once (v1 timeline behaviour)';
/** The loop attributes a legacy-engine audio clip carries when it loops (seconds or beats; 0 or absent = no loop range). */
const LOOP_ATTRS: readonly string[] = ['loopStart', 'loopLength', 'loopStartBeats', 'loopLengthBeats'];
/** How far a clip may run past its file before it counts as "longer than its file" (header rounding). */
const LENGTH_TOLERANCE_S = 0.001;

/**
 * S-615: how many of an Edit track's audio clips (AUDIOCLIP, and WAVECLIP from `other`) v1 would LOOP, which the copy
 * plays once (the converter carries one clip, the rest of the file, per scene loop): autoTempo on, a non-zero loop
 * range, or a clip longer than its file after its offset (when the file's length is known).
 */
export function loopedClipCount(edit: EditJsonTrack | undefined, fileSeconds: number | null): number {
  if (!edit) return 0;
  const clips = [...(edit.audioClips ?? []), ...(edit.other ?? []).filter((o) => o.name === 'WAVECLIP')];
  const num = (v: unknown): number => (typeof v === 'string' || typeof v === 'number' ? Number(v) : Number.NaN);
  let n = 0;
  for (const c of clips) {
    const a = c.attrs ?? {};
    const autoTempo = a.autoTempo === '1' || a.autoTempo === 'true' || a.autoTempo === 1 || a.autoTempo === true;
    const looped = LOOP_ATTRS.some((k) => {
      const v = num(a[k]);
      return Number.isFinite(v) && v !== 0;
    });
    const len = num(a.length);
    const off = Number.isFinite(num(a.offset)) ? Math.max(0, num(a.offset)) : 0;
    const longer = fileSeconds !== null && Number.isFinite(len) && len > Math.max(0, fileSeconds - off) + LENGTH_TOLERANCE_S;
    if (autoTempo || looped || longer) n += 1;
  }
  return n;
}

/** S-620: the not-carried line of an audible v1 clip attribute the core's audio clip has no field for. */
export const CLIP_ATTR_NOT_CARRIED = 'audio clip attribute not carried (audible in v1)';
/** S-620: muted v1 clips: silent in v1, so the copy leaves them out (the track is carried). */
export const MUTED_CLIP_LEFT_OUT = 'muted audio clips left out (silent in v1 too)';

/** What the copy carries of an audio track's v1 clip (the Edit's first AUDIOCLIP/WAVECLIP), in the file's frames. */
export interface ClipCarry {
  gainDb: number;
  startFrames: number;
  /** null: the rest of the file (the clip is as long as its file). */
  lengthFrames: number | null;
  /** Edit offset in frames, when the Edit names one (the DB's offset_samples wins when it is set). */
  offsetFrames: number | null;
  muted: boolean;
  /** Audible attributes the core's clip cannot carry: `attr=value`. */
  notCarried: string[];
  clips: number;
  /** With more than one Edit clip: which of gain/start/offset/length differ from the first's (empty: they agree). */
  differing?: string[];
}

/**
 * S-620 (D-452): read an audio track's v1 clip from the Edit (edit-json `audioClips`, WAVECLIPs from `other`): clip gain
 * (dB) -> gainDb; start, length and offset (seconds) -> frames at the file's header rate (a length shorter than the
 * file after its offset becomes lengthFrames; equal or unknown stays the rest of the file); mute -> left out; pan,
 * fades, reverse, speed/pitch/transpose, channel selection and auto-crossfade are audible but have no field on the
 * core's clip: listed in notCarried. Metadata (name, id, colour, sync, elastiqueMode, resamplingQuality, proxyAllowed,
 * autoTempo off, LOOPINFO) is not read. No Edit clip: v1's defaults (gain 0, the whole file).
 */
export function clipCarry(edit: EditJsonTrack | undefined, header: { rate: number; frames: number } | null): ClipCarry {
  const clips = edit ? [...(edit.audioClips ?? []), ...(edit.other ?? []).filter((o) => o.name === 'WAVECLIP')] : [];
  const out: ClipCarry = { gainDb: 0, startFrames: 0, lengthFrames: null, offsetFrames: null, muted: false, notCarried: [], clips: clips.length };
  const first = clips[0];
  if (!first) return out;
  const a = first.attrs ?? {};
  if (clips.length > 1) {
    const field = (c: { attrs: Record<string, unknown> }, k: string): string => String(Number((c.attrs ?? {})[k] ?? 0));
    out.differing = ['gain', 'start', 'offset', 'length'].filter((k) => clips.some((c) => field(c, k) !== field(first, k)));
  }
  const num = (k: string): number => {
    const v = a[k];
    return typeof v === 'string' || typeof v === 'number' ? Number(v) : Number.NaN;
  };
  const truthy = (k: string): boolean => a[k] === '1' || a[k] === 'true' || a[k] === 1 || a[k] === true;
  const gain = num('gain');
  if (Number.isFinite(gain)) out.gainDb = gain;
  out.muted = truthy('mute');
  const rate = header && header.rate > 0 ? header.rate : null;
  const start = num('start');
  if (Number.isFinite(start) && start > 0) {
    if (rate) out.startFrames = Math.round(start * rate);
    else out.notCarried.push(`start=${String(a.start)}`);
  }
  const off = num('offset');
  const offS = Number.isFinite(off) && off > 0 ? off : 0;
  if (offS > 0) {
    if (rate) out.offsetFrames = Math.round(offS * rate);
    else out.notCarried.push(`offset=${String(a.offset)}`);
  }
  const len = num('length');
  if (header && rate && Number.isFinite(len) && len > 0 && len < header.frames / rate - offS - LENGTH_TOLERANCE_S) out.lengthFrames = Math.max(1, Math.round(len * rate));
  const nonZero = (k: string): boolean => Number.isFinite(num(k)) && num(k) !== 0;
  if (nonZero('pan')) out.notCarried.push(`pan=${String(a.pan)}`);
  if (nonZero('fadeIn')) out.notCarried.push(`fadeIn=${String(a.fadeIn)}`);
  if (nonZero('fadeOut')) out.notCarried.push(`fadeOut=${String(a.fadeOut)}`);
  if (truthy('isReversed')) out.notCarried.push('isReversed=1');
  if (Number.isFinite(num('speed')) && num('speed') !== 1 && num('speed') !== 0) out.notCarried.push(`speed=${String(a.speed)}`);
  if (nonZero('pitchChange')) out.notCarried.push(`pitchChange=${String(a.pitchChange)}`);
  if (nonZero('transpose')) out.notCarried.push(`transpose=${String(a.transpose)}`);
  if (truthy('autoCrossfade')) out.notCarried.push('autoCrossfade=1');
  if (typeof a.channels === 'string' && a.channels.trim() !== '') out.notCarried.push(`channels=${a.channels}`);
  return out;
}

/** S-620 r2: what an Edit track's Volume & Pan plugins say (the legacy engine's AudioTrack::getVolumePlugin is the LAST one). */
export interface EditVolumePan {
  /** How many Volume & Pan plugins the track holds (each enabled one applies in series). */
  count: number;
  /** The last one, or null when there is none. */
  last: { enabled: boolean; pan: number | null; volumeDb: number | null; panLaw: string | null } | null;
}

/** the legacy engine's volumeFaderPositionToDB (the legacy AudioUtilities.cpp): 20 ln(pos) + 6, -100 at 0. */
export function faderPositionToDb(pos: number): number {
  return pos > 0 ? 20 * Math.log(pos) + 6 : -100;
}

/** S-620 r2: read the track's Volume & Pan plugins (the last is the one legacy-engine uses for the track's level and pan). */
export function editVolumePan(edit: EditJsonTrack | undefined): EditVolumePan {
  const vps = (edit?.plugins ?? []).filter((p) => attrStr(p.attrs, 'type') === 'volume');
  const vp = vps[vps.length - 1];
  if (!vp) return { count: 0, last: null };
  const num = (k: string): number | null => {
    const v = attrStr(vp.attrs, k);
    return v !== '' && Number.isFinite(Number(v)) ? Number(v) : null;
  };
  const pan = num('pan');
  const vol = num('volume');
  return {
    count: vps.length,
    last: {
      enabled: attrStr(vp.attrs, 'enabled') !== '0',
      pan: pan === null ? null : Math.min(1, Math.max(-1, pan)),
      volumeDb: vol === null ? null : faderPositionToDb(vol),
      panLaw: attrStr(vp.attrs, 'panLaw') !== '' ? attrStr(vp.attrs, 'panLaw') : null,
    },
  };
}

/** S-620: an Edit track's (last, enabled) Volume & Pan pan in [-1, 1], or null (none, disabled, unreadable). */
export function editTrackPan(edit: EditJsonTrack | undefined): number | null {
  const l = editVolumePan(edit).last;
  return l && l.enabled ? l.pan : null;
}

/** S-620 r2: report lines of the track mix read from the Edit's Volume & Pan. */
export const VP_DISABLED = 'tracks whose Volume & Pan is switched off in v1: carried at 0 dB and centre, as v1 plays them';
export const VP_MULTIPLE = 'tracks with more than one Volume & Pan in the Edit (v1 applies each enabled one in series; the last is carried)';
/**
 * The legacy engine's stored panLaw (the legacy AudioUtilities.h): absent / 0 = PanLawLinear; -1 = PanLawDefault, which plays
 * getDefaultPanLaw() = PanLawLinear (the legacy AudioUtilities.cpp; nothing in sas-audio-engine calls setDefaultPanLaw).
 * Both are what the core plays. 1-4 (2.5 / 3 / 4.5 / 6 dB centre) and anything unreadable are not carried.
 */
export function panLawIsLinear(panLaw: string | null): boolean {
  return panLaw === null || panLaw.trim() === '0' || panLaw.trim() === '-1';
}
/** the legacy engine's stored panLaw other than linear (see panLawIsLinear): not carried. */
/** S-620 r2 (A3): the DB's signed offset_samples and the Edit's clip disagree; the Edit's is carried. */
export const PLACEMENT_DIFFERS = 'audio clip placement differs between the DB and the Edit (the Edit\'s, what v1 plays, is carried)';
export const PAN_LAW_NOT_CARRIED = 'Volume & Pan with a pan law other than linear (not carried)';

/** S-620 r2 (A3): a v1 offset_samples (signed) read as v1 does (persistedClipPlacement): positive = the clip's position,
 * negative = a head skip, both in the stored cue rate, else the engine rate (unknown here: 48 kHz, v1's fallback). */
export function dbPlacement(stored: number | null, cues: unknown, fallbackRate = 48000): { positionS: number; sourceOffsetS: number; rate: number; rateFromCues: boolean } | null {
  if (typeof stored !== 'number' || !Number.isInteger(stored) || stored === 0) return null;
  const cueRate = cueRateOf(cues);
  const rate = cueRate ?? fallbackRate;
  return stored > 0 ? { positionS: stored / rate, sourceOffsetS: 0, rate, rateFromCues: cueRate !== null } : { positionS: 0, sourceOffsetS: -stored / rate, rate, rateFromCues: cueRate !== null };
}

/** The stored cue rate (`cue_points_json.sample_rate`), v1's first choice for offset_samples, or null. */
export function cueRateOf(cues: unknown): number | null {
  const v = cues && typeof cues === 'object' && 'sample_rate' in cues ? Number((cues as { sample_rate: unknown }).sample_rate) : Number.NaN;
  return Number.isFinite(v) && v > 0 ? v : null;
}

/** S-620 r4: the engine rates v1 ran at (its device rate when no cue rate was stored). */
export const ENGINE_RATE_CANDIDATES: readonly number[] = [44100, 48000];

/** S-620 r4: an Edit clip's own start / offset in seconds (0 when absent). */
export function editClipSeconds(edit: EditJsonTrack | undefined): { start: number; offset: number } | null {
  const clip0 = edit ? [...(edit.audioClips ?? []), ...(edit.other ?? []).filter((o) => o.name === 'WAVECLIP')][0] : undefined;
  if (!clip0) return null;
  const sec = (k: string): number => {
    const v = Number((clip0.attrs ?? {})[k] ?? 0);
    return Number.isFinite(v) && v > 0 ? v : 0;
  };
  return { start: sec('start'), offset: sec('offset') };
}

/** S-620 r4: the rates (of `rates`) at which a v1 offset_samples puts the clip where the Edit has it (1 ms or 1 frame). */
export function matchingRates(stored: number | null, edit: { start: number; offset: number }, rates: readonly number[]): number[] {
  return rates.filter((r) => {
    const d = dbPlacement(stored, null, r) ?? { positionS: 0, sourceOffsetS: 0 };
    const tol = Math.max(0.001, 1 / r);
    return Math.abs(edit.start - d.positionS) <= tol && Math.abs(edit.offset - d.sourceOffsetS) <= tol;
  });
}

/** S-620 r4: report lines of the rate-aware placement. */
export const PLACEMENT_UNCERTAIN = 'audio clip placement uncertain: no stored cue rate and no rate inferred for the project (carried at 48 kHz)';
export const RATE_INFERRED = "audio clip offsets read at the project's inferred engine rate (from tracks where the Edit and the DB agree)";
export const RATE_UNKNOWN_CHECK_BY_EAR = 'projects with DB-only clip offsets and no inferable engine rate: check these clips by ear';
export const RATE_CONFLICT = 'tracks whose Edit agrees with the DB at different engine rates (no project rate inferred)';

export interface EditJson {
  schema: 'edit-json/1';
  tracks: EditJsonTrack[];
}

/** One plugin's non-default Dry/Wet the copy does not carry (S-539). */
export interface HostNotCarried {
  /** The track or panel bus it sits on (its display name). */
  owner: string;
  plugin: string;
  dry: number;
  wet: number;
  /** Where v1 keeps it: the panel bus blob, the track's FX blob, a freeze snapshot, the Edit copy. */
  homes: Array<'panelBus' | 'trackFx' | 'freezeSnapshot' | 'edit'>;
}

/** A non-default host mix (the legacy engine's defaults: dry 0, wet 1), compared to 1 ppm as the engine does. */
export function nonDefaultHost(v: unknown): { dry: number; wet: number } | null {
  const h = hostMixOf(v);
  if (!h) return null;
  return ppm(h.dry) !== ppm(DEFAULT_HOST_MIX.dry) || ppm(h.wet) !== ppm(DEFAULT_HOST_MIX.wet) ? h : null;
}

export interface ReportItem {
  what: string;
  count: number;
  detail?: string;
}

export interface StageAReport {
  schema: typeof STAGE_A_REPORT_SCHEMA;
  source: { nameShown: string; documentIdSha256: string | null; legacyProjectIdSha256: string; snapshotSha: string; runId: string; takenAt: string };
  carried: { scenes: number; tracks: number; audioTracks: number; sampleTracks: number; buses: number; arrangements: number; dataValues: number; sideFiles: number };
  /** "What will not come across". */
  notCarried: ReportItem[];
  /** "What will be different". */
  different: ReportItem[];
  /** Where each slot's state came from. */
  slotSources: Record<'freezeSnapshot' | 'edit' | 'db' | 'none', number>;
  /**
   * S-539 (mgmt ruling: warn per song, visible, never a silent drop): every non-default Dry/Wet (`host`: dry != 0 or
   * wet != 1) the copy loses until the core holds a plugin's Dry/Wet, one entry per plugin, with every v1 home it was
   * found in. Names only, never an id (R2-N1).
   */
  hostNotCarried: HostNotCarried[];
  scan: { replaced: number; dangling: number; opaque: string[] };
  /**
   * S-627: the v1 volume lanes the plan carries. `derived`: as `$derivedFaderCurve` (an Animate fade, #29 A2);
   * `user`: as `$faderCurve`, of which `editedAfterPush` had a push record but no longer equal the fade and
   * `fadeWithoutPushState` have an enabled fade in the blob but no push record (Q4). Counts only (R2-N1).
   */
  lanes: { derived: number; user: number; editedAfterPush: number; fadeWithoutPushState: number };
}

export interface PlanInputs {
  store: ReadonlyLegacyStore;
  projectId: string;
  runId: string;
  snapshotSha: string;
  takenAt: string;
  edit: EditJson | null;
  /** The clone pass's outcome by request key (collectCloneRequests' keys). */
  clones: ReadonlyMap<string, CloneOutcome>;
  instrumentView: InstrumentClassifierView;
  /** Folders the sources came from (red team B1: the destination may not lie under any). */
  protectedRoots: readonly string[];
  /** Edit-blob reader (oversized plugin states): `edit-blobs/<sha>.txt` under the run folder. */
  readEditBlob?: (rel: string) => Buffer | null;
  /**
   * S-680 part 2: offload large panel values (S-655) with `convert.putData` parts. Off until stage B serves the
   * command (a plan naming it is refused today); off, a value over 1 MiB is reported here and dropped by stage B.
   */
  dataPut?: boolean;
  /** S-615 / S-620: a cloned file's rate and frame count from its header (`files/f<n>.<ext>` under the run folder), or null. */
  fileHeader?: (rel: string) => { rate: number; frames: number } | null;
}

/**
 * S-677 / D-527: a carried freeze's names, for the app's own sheet only (never in report.json, R2-N1): the plan's fresh
 * track id, the track's name and each slot's plugin name, so stage B's `freezes[i].unrestorable` reads in plain words.
 */
export interface FrozenTrackName {
  trackId: string;
  name: string;
  slots: Record<string, string>;
}

/** A chain's slot ids to the plugin names v1 shows (an external's name, else a built-in's type). */
export function slotNames(chain: readonly unknown[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const slot of chain) {
    const o = slot as { $external?: { id?: unknown; legacy?: { name?: unknown; juceIdentifier?: unknown } }; id?: unknown; type?: unknown; builtin?: unknown };
    const e = o.$external;
    if (e && typeof e.id === 'string') out[e.id] = typeof e.legacy?.name === 'string' && e.legacy.name !== '' ? e.legacy.name : typeof e.legacy?.juceIdentifier === 'string' ? e.legacy.juceIdentifier : 'plugin';
    else if (typeof o.id === 'string') out[o.id] = typeof o.builtin === 'string' ? (BUILTIN_DISPLAY_NAMES[o.builtin] ?? o.builtin) : typeof o.type === 'string' ? o.type : 'plugin';
  }
  return out;
}

export interface BuiltPlan {
  /** S-677: the carried freezes' names (the sheet's words; not part of report.json). */
  frozenTracks: FrozenTrackName[];
  plan: ConvertPlan;
  files: Record<string, string>;
  blobs: Map<string, Buffer>;
  report: StageAReport;
}

// ---- rows -------------------------------------------------------------------------------------------------------------

interface ProjectRow { id: string; name: string; tempo: number | null; time_signature_num: number | null; time_signature_den: number | null; document_id: string | null }
interface SceneRow {
  id: string; name: string | null; display_name?: string | null; position: number | null; length_bars: number | null; color: string | null; genre: string | null;
  extracted_key: string | null; extracted_progression: string | null; extracted_bpm: number | null; contract_prompt: string | null;
  scene_type: string | null; transition_from_scene_id: string | null; transition_to_scene_id: string | null; time_signature: string | null;
  chord_progression_id: string | null; source_scene_id: string | null;
}
interface TrackRow {
  id: string; scene_id: string; display_name: string; role: string | null; midi_data: string | null; volume: number | null; pan: number | null;
  muted: number | null; soloed: number | null; plugin_id: string | null; instrument_plugin_id: string | null; preset_state: string | null;
  color: string | null; locked: number | null; layer_family: string | null; seed: number | null; generation_version: number | null;
  content_type: string | null; alt_group_id: string | null; alt_group_order: number | null; source_scene: string | null; imported_from_track_id: string | null; prompt: string | null;
}
interface AudioRow {
  id: string; scene_id: string; display_name: string; volume: number | null; muted: number | null; soloed: number | null; offset_samples: number | null;
  plugin_id: string | null; color: string | null; cue_points_json: string | null; description: string | null; file_name: string | null;
  raw_file_path: string | null; processed_file_path: string | null;
}
interface SampleTrackRow { id: string; scene_id: string; display_name: string; volume: number | null; pan: number | null; muted: number | null; soloed: number | null; file_path: string | null; filename: string | null }
interface PluginDataRow { id: string; plugin_id: string; scope: string | null; scope_id: string | null; key: string; value: string }

const LIVE_TRACK = `COALESCE(binding_status, '') NOT IN ('deleted', 'orphaned') AND scene_id IS NOT NULL AND transition_id IS NULL`;

/** S-677 / D-526: a frozen chain's plugin carried without its state (an unfreeze would bring it back on its default). */
export const FROZEN_STATE_NOT_CARRIED = "frozen tracks that can't be fully unfrozen: a plugin's state is not carried (the track stays frozen; an unfreeze brings that plugin back on its default)";
/** S-677 / D-527: a frozen track kept frozen although v1 plays it in a way the copy does not carry. */
export const FREEZE_KEPT_TRANSITION = "frozen tracks in a transition scene: kept frozen; the new engine can't re-freeze them once unfrozen";
export const FREEZE_KEPT_MUTED = 'frozen tracks whose stem clip v1 mutes: kept frozen, the mute not carried';
export const FREEZE_KEPT_NO_TIME = 'frozen tracks with no readable freeze time: kept frozen, the time left unknown';
/** The record's frozenAt when v1's created_at is unreadable (a core record token). */
export const UNKNOWN_FROZEN_AT = 'unknown';

/** S-677 follow-up: the Edit types of v1's bus Duck and Motion (sas-audio-engine DuckerPlugin / MotionFilterPlugin). */
export const BUS_DUCKER_TYPE = 'sasDucker';
export const BUS_MOTION_TYPE = 'sasMotionFilter';
export const BUS_DUCK_CARRIED = "bus Ducks carried with v1's onsets as they are (they follow the kicks again once the Duck is set again)";
export const BUS_MOTION_CARRIED = 'bus Motion carried as v1 plays it';
export const BUS_DUCK_NOT_IN_EDIT = "bus Ducks the panel set that the Edit copy does not hold (not carried; set the Duck again)";
export const BUS_MOTION_NOT_IN_EDIT = "bus Motion the panel set that the Edit copy does not hold (not carried; set the Motion again)";
export const BUS_DUCK_KNOBS_NOT_KEPT = "bus Duck knobs (source, length) not kept: the scene's record is over the core's 1 KiB (the Duck keeps its onsets and reads its default knobs)";
export const BUS_MOTION_ANCHORS = "bus Motion restart points (an arrangement's cycle anchors; not carried)";
/** The strip's Duck knobs (plugin-host-mixins/bus.ts DUCK_SOURCES / DUCK_LENGTHS). */
const DUCK_SOURCE_NAMES: readonly string[] = ['kicks', 'four-floor', 'eighths'];
const DUCK_LENGTH_NAMES: readonly string[] = ['preset', '1/8', '1/4', '1/2', 'bar'];

/** S-686: the clone-pass key of a sampler-marker row's panel sample (`track:<id>:samplePath`). */
export function panelSampleCloneKey(trackId: string): string {
  return `samplepath:${trackId}`;
}
export const SAMPLER_REARMED = "drum samplers with no sampler in the Edit copy, armed from their panel's sample as v1's re-arm does";

/** S-686: each live sampler-marker row's panel sample (the latest `track:<id>:samplePath` in its scene), by track id. */
export function panelSamples(store: ReadonlyLegacyStore, projectId: string): Map<string, string> {
  const out = new Map<string, string>();
  const rows = store.select<{ id: string; scene_id: string; instrument_plugin_id: string | null }>(`SELECT id, scene_id, instrument_plugin_id FROM tracks WHERE project_id = ? AND ${LIVE_TRACK} ORDER BY track_index, created_at`, projectId);
  for (const t of rows) {
    if (!SAMPLER_MARKERS.includes(t.instrument_plugin_id ?? '')) continue;
    const r = store.select<{ value: string }>(`SELECT value FROM plugin_data WHERE project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ? ORDER BY rowid DESC LIMIT 1`, projectId, t.scene_id, `track:${t.id}:samplePath`)[0];
    const v = r ? parseJson(r.value) : null;
    if (typeof v === 'string' && isSoundFilePath(v)) out.set(t.id, v);
  }
  return out;
}

/** S-686: v1's re-arm zone for a marker row from its cloned panel sample, or null (none stored, not cloned, not audio). */
function panelSampleZone(t: ChainTrack, inp: PlanInputs, files: Record<string, string>): { zone: Record<string, unknown>; name: string } | null {
  const c = inp.clones.get(panelSampleCloneKey(t.id));
  if (!c || c.status !== 'cloned' || !c.fileId || !c.rel) return null;
  const ext = path.extname(c.rel).slice(1);
  if (!NATIVE_FORMATS.includes(ext) && !D453_FORMATS.includes(ext)) return null;
  files[c.fileId] = c.rel;
  return { zone: { sample: { $file: c.fileId }, rootKey: 60, minKey: 0, maxKey: 127, openEnded: !drumRoleHonorsNoteOff(t.role ?? null) }, name: path.basename(c.source) };
}

/** S-680: the clone-pass key of an audio-content track's render. */
export function renderCloneKey(trackId: string): string {
  return `render:${trackId}`;
}

/** S-680: report lines. */
export const RENDER_CARRIED = 'generated audio tracks carried as their render (an audio clip; no instrument), as v1 plays them';
export const RENDER_NOT_CARRIED = 'generated audio tracks whose render is not carried (they arrive silent, with no instrument)';
export const RENDER_FROZEN_LIVE = 'frozen generated audio tracks carried live on their render (it plays through the same effects; there is nothing to unfreeze)';
export const RENDER_FROZEN_SILENT = 'frozen generated audio tracks with neither their render nor their stem (they arrive live and silent)';
export const RENDER_FROZEN_KEPT = "frozen generated audio tracks kept frozen on their stem (their render is not carried: an unfreeze leaves them silent)";

/** S-680: an audio-content track's render as v1 stores it (plugin_data, scene scope) and the path v1 resolves. */
export interface AudioContentRender {
  trackId: string;
  sceneId: string;
  /** The stored value (`./…` project-relative, `~app/…` app-relative, or absolute). */
  stored: string;
  /** The absolute path v1 opens (audio-path-utils.ts resolveAudioPath), or null when it cannot be resolved here. */
  source: string | null;
  offsetSamples: number | null;
  cues: unknown;
}

/**
 * S-680: v1's render of every live audio-content MIDI row (`tracks.content_type = 'audio'`: engine-load.ts skips Surge
 * XT for them and restores the clip from `track:<dbId>:audio_file_path` in the track's scene, the latest row, with
 * `offset_samples` / `cue_points` beside it). Project-scoped on both tables; nothing is opened here.
 */
export function audioContentRenders(store: ReadonlyLegacyStore, projectId: string, userData: string | null): Map<string, AudioContentRender> {
  const out = new Map<string, AudioContentRender>();
  const project = store.select<{ project_path: string | null }>(`SELECT project_path FROM projects WHERE id = ?`, projectId)[0];
  const projectDir = project?.project_path ? path.dirname(project.project_path) : null;
  const rows = store.select<{ id: string; scene_id: string }>(`SELECT id, scene_id FROM tracks WHERE project_id = ? AND content_type = 'audio' AND ${LIVE_TRACK} ORDER BY track_index, created_at`, projectId);
  const read = (sceneId: string, key: string): unknown => {
    const r = store.select<{ value: string }>(`SELECT value FROM plugin_data WHERE project_id = ? AND scope = 'scene' AND scope_id = ? AND key = ? ORDER BY rowid DESC LIMIT 1`, projectId, sceneId, key)[0];
    return r ? parseJson(r.value) : undefined;
  };
  for (const t of rows) {
    const stored = read(t.scene_id, `track:${t.id}:audio_file_path`);
    if (typeof stored !== 'string' || stored === '') continue;
    let source: string | null;
    if (stored.startsWith('./')) source = projectDir ? path.join(projectDir, stored.slice(2)) : null;
    else if (stored.startsWith('~app/')) source = userData ? path.join(userData, stored.slice(5)) : null;
    else source = path.isAbsolute(stored) ? stored : null;
    const off = read(t.scene_id, `track:${t.id}:offset_samples`);
    out.set(t.id, { trackId: t.id, sceneId: t.scene_id, stored, source, offsetSamples: typeof off === 'number' && Number.isInteger(off) ? off : null, cues: read(t.scene_id, `track:${t.id}:cue_points`) ?? null });
  }
  return out;
}

/** S-677: the clone-pass key of a track's freeze stem. */
export function freezeCloneKey(trackId: string): string {
  return `freeze:${trackId}`;
}

/**
 * S-677: each live MIDI track's active freeze (`is_active = 1`, the latest when v1 left more than one, as frozenFlags
 * and v1's own reads pick it), by the track's id. Project-scoped on both tables.
 */
export function activeFreezes(store: ReadonlyLegacyStore, projectId: string): Map<string, V1FreezeRow> {
  const out = new Map<string, V1FreezeRow>();
  for (const f of store.select<V1FreezeRow>(
    `SELECT f.id, f.scene_id, f.track_id, f.track_kind, f.wav_path, f.clip_gain_db, f.created_at, f.is_active
       FROM track_freezes f JOIN tracks t ON t.id = f.track_id AND t.project_id = f.project_id
      WHERE f.project_id = ? AND f.is_active = 1 AND f.track_kind = 'synth'
        AND COALESCE(t.binding_status, '') NOT IN ('deleted', 'orphaned') AND t.scene_id IS NOT NULL AND t.transition_id IS NULL
      ORDER BY f.created_at DESC, f.id`,
    projectId
  )) {
    if (!out.has(f.track_id)) out.set(f.track_id, f);
  }
  return out;
}

/** S-677: the most distinct alternative groups one core scene holds (sas-model alt_group::MAX_PER_SCENE). */
export const ALT_GROUPS_PER_SCENE = 32;
/** S-674: the highest core `altOrder` (alt_group::MAX_ORDER). */
export const ALT_ORDER_MAX = 1023;
export const ALT_NO_ORDER = 'alternative-group members with no order (left out of their group)';
export const ALT_ORDER_RANGE = 'alternative-group members whose order is outside 0-1023 (left out of their group)';
export const ALT_GROUPS_OVER = 'alternative groups over the 32 a scene holds (left out)';

function sha256Hex(b: Buffer | string): string {
  return createHash('sha256').update(b).digest('hex');
}

import { stripControlChars } from '../../../shared/utils/sanitize-text';

/** The name rule (§2.1 N8): control characters removed, at most `max` UTF-8 bytes. */
export function cleanName(s: string, max = 256): string {
  const cps = Array.from(stripControlChars(s).trim());
  // S-695: cut whole code points, never half a surrogate pair, until the UTF-8 form fits `max` bytes.
  let bytes = Buffer.byteLength(cps.join(''), 'utf8');
  while (bytes > max && cps.length > 0) bytes -= Buffer.byteLength(cps.pop() as string, 'utf8');
  return cps.join('');
}

/** A uuid, dashed or as 32 hex digits, anywhere in a string (case ignored). */
const EMBEDDED_ID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?<![0-9a-f])[0-9a-f]{32}(?![0-9a-f])/gi;
const idKey = (s: string): string => s.toLowerCase().replace(/-/g, '');

/** An id-shaped string: a whole uuid, dashed or 32 hex. v1 keeps ids in some `name` columns (S-695). */
function looksLikeId(s: string): boolean {
  return /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(s);
}

export interface SceneNameRow { id: string; name?: string | null; display_name?: string | null }

/**
 * S-695: a v1 scene's user-facing name. `loop_sections.name` is the engine-join key and holds the scene's own id
 * (migration 074); the user's name is `display_name` (migration 017). v1 shows `display_name || name`, but the copy
 * never carries a legacy id (sas-convert T15 refuses them):
 * - a whole-id value is skipped (display_name, then name, then `fallback`);
 * - an id embedded in the name (a duplicate's "<source id> (copy)", scene-service duplicate) is replaced by that scene's
 *   resolved name from `resolved` (keyed by `idKey`); any other embedded id, or no `resolved` map, gives `fallback`.
 */
export function sceneDisplayName(s: SceneNameRow, fallback: string, resolved?: ReadonlyMap<string, string>): string {
  return entityDisplayName(s.id, [s.display_name, s.name], fallback, resolved);
}

/**
 * S-695 / S-710: the shared name rule for any v1 entity the copy names (scenes, arrangements, arrangement variants).
 * The first `candidates` value that is not empty after {@link cleanName}, not the entity's own id and not a whole id
 * (dashed uuid or 32 hex) is picked; an id embedded in it is replaced by its resolved name from `resolved` (keyed by
 * `idKey`); an embedded id with no resolved name, or nothing usable, gives `fallback`.
 */
export function entityDisplayName(
  ownId: string,
  candidates: ReadonlyArray<string | null | undefined>,
  fallback: string,
  resolved?: ReadonlyMap<string, string>
): string {
  const usable = (v: string): boolean => v !== '' && idKey(v) !== idKey(ownId) && !looksLikeId(v);
  const pick = candidates.map((c) => cleanName(c ?? '')).find(usable) ?? '';
  if (!pick) return fallback;
  let foreign = false;
  const out = pick.replace(EMBEDDED_ID_RE, (m) => {
    const r = resolved?.get(idKey(m));
    if (r === undefined) foreign = true;
    return r ?? '';
  });
  if (foreign) return fallback;
  return cleanName(out) || fallback;
}

/**
 * S-695: every scene's name, keyed by its legacy id. Two passes, no recursion: plain names first (an embedded id gives
 * the scene's `Scene N`), then the names with embedded scene ids replaced by those plain names.
 */
export function sceneNames(scenes: readonly SceneNameRow[]): Map<string, string> {
  const plain = new Map<string, string>();
  scenes.forEach((s, i) => plain.set(idKey(s.id), sceneDisplayName(s, `Scene ${i + 1}`)));
  const out = new Map<string, string>();
  scenes.forEach((s, i) => out.set(s.id, sceneDisplayName(s, `Scene ${i + 1}`, plain)));
  return out;
}

/** S-710: a v1 arrangement's name in the copy (`arrangements.name`, the doc's `name`): the shared rule, else `Arrangement N`. */
export function arrangementDisplayName(a: { id: string; name?: string | null }, n: number, scenes?: ReadonlyMap<string, string>): string {
  return entityDisplayName(a.id, [a.name], `Arrangement ${n}`, scenes);
}

/**
 * S-710: the doc's names by the shared rule, in place: `name` (`Arrangement N`, N its place among the project's
 * arrangements) and each NAMED variant's `name` (`arrangement_variants.name`; `Variant N`, N its place in play order:
 * by first placement (orderKey, then instance id), unplaced variants after by id). A variant with no name stays
 * unnamed (v1 shows its scene's name). Each labelled instance's `label` (K its place in play order) by the same
 * rule; one with nothing usable loses its label, so the scene's name shows. `scenes`: the copy's scene names keyed by
 * `idKey`, for embedded scene ids.
 * Returns the names set, for {@link nameLeaks}.
 */
export function nameArrangementDoc(doc: ArrangementDoc, n: number, scenes: ReadonlyMap<string, string>): Array<{ what: string; name: string }> {
  const out: Array<{ what: string; name: string }> = [];
  const d = doc as ArrangementDoc & { name: string };
  d.name = arrangementDisplayName({ id: String(doc.id), name: doc.name }, n, scenes);
  out.push({ what: `arrangement ${n}`, name: d.name });
  const placed = Object.values(doc.instances)
    .map((i) => ({ id: String(i.id), key: String(i.orderKey), variantId: String(i.variantId) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const order: string[] = [];
  for (const i of placed) if (!order.includes(i.variantId) && i.variantId in doc.variants) order.push(i.variantId);
  for (const vid of Object.keys(doc.variants).sort()) if (!order.includes(vid)) order.push(vid);
  // red team MEDIUM: an instance label by the same rule; nothing usable drops it (the scene's name shows)
  placed.forEach((i, k) => {
    const inst = doc.instances[i.id as keyof typeof doc.instances] as { label?: string | null };
    if (inst.label === undefined || inst.label === null) return;
    const label = entityDisplayName(i.id, [inst.label], '', scenes);
    if (label === '') {
      delete inst.label;
      return;
    }
    inst.label = label;
    out.push({ what: `arrangement ${n} instance ${k + 1}`, name: label });
  });
  order.forEach((vid, k) => {
    const v = doc.variants[vid as keyof typeof doc.variants] as { id: unknown; name?: string };
    if (v.name === undefined || v.name === null) return;
    v.name = entityDisplayName(vid, [v.name], `Variant ${k + 1}`, scenes);
    out.push({ what: `arrangement ${n} variant ${k + 1}`, name: v.name });
  });
  return out;
}

/**
 * S-710: the names the copy shows that still hold an id: a uuid (dashed or 32 hex) or any of the plan's legacy ids,
 * case ignored (what sas-convert T15 refuses). Empty when the name rule did its job; buildConvertPlan refuses the copy
 * in stage A otherwise, naming each place (never the id).
 */
export function nameLeaks(names: ReadonlyArray<{ what: string; name: string }>, legacyIds: readonly string[]): string[] {
  const low = legacyIds.map((l) => l.toLowerCase()).filter((l) => l !== '');
  return names
    .filter(({ name }) => {
      EMBEDDED_ID_RE.lastIndex = 0;
      const shaped = EMBEDDED_ID_RE.test(name);
      EMBEDDED_ID_RE.lastIndex = 0;
      const n = name.toLowerCase();
      return shaped || low.some((l) => n.includes(l));
    })
    .map(({ what }) => what);
}

/** The plan's `legacyIds` (what sas-convert T15 scans for): distinct, 8-128 printable ASCII bytes, sorted. */
export function planLegacyIdList(ids: readonly string[]): string[] {
  return [...new Set(ids.filter((l) => l.length >= 8 && l.length <= 128 && /^[\x21-\x7e]+$/.test(l)))].sort();
}

/** S-710: the stage-A refusal when {@link nameLeaks} finds any (the run stops before stage B). */
export const NAME_HOLDS_ID = 'stage A refused the copy: a name still holds an id (sas-convert T15 would refuse it)';

/** S-718: the stage-A refusal when {@link docLeaks} finds any (the run stops before stage B). */
export const DOC_HOLDS_ID = 'stage A refused the copy: an arrangement still holds a legacy id (sas-convert T15 would refuse it)';

const UUID_AT = /(?=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))/g;
const WHOLE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * S-718: the backstop behind the generic remap. Every carried arrangement document is scanned, keys and values, for
 * any of the plan's legacy ids, case ignored (what sas-convert T15 refuses in any byte of the package): an id the remap
 * cannot replace (one not in the table, such as the project's document id; a non-uuid legacy id; one inside a value
 * skipped as opaque). Each hit is named by place only: `what` and the top-level field holding it ("arrangement 2
 * (layout)"); a field whose own name holds a legacy id, or is not a plain word, gives `what` alone. Never the id.
 * Uuid-shaped ids are found at every offset in one pass (a set lookup); the rest by substring.
 * Case folding: JS `toLowerCase` is Unicode while T15's (Rust) is ASCII-only, so a non-ASCII letter can fold here and
 * not there (U+212A KELVIN SIGN lowers to `k`): docLeaks can only refuse more than T15 would, never less.
 */
export function docLeaks(docs: ReadonlyArray<{ what: string; doc: Record<string, unknown> }>, legacyIds: readonly string[]): string[] {
  const low = [...new Set(legacyIds.map((l) => l.toLowerCase()).filter((l) => l !== ''))];
  const uuids = new Set(low.filter((l) => WHOLE_UUID.test(l)));
  const others = low.filter((l) => !uuids.has(l));
  const holds = (text: string): boolean => {
    if (uuids.size > 0) for (const m of text.matchAll(UUID_AT)) if (uuids.has(m[1] as string)) return true;
    return others.some((l) => text.includes(l));
  };
  const out: string[] = [];
  for (const { what, doc } of docs) {
    for (const k of Object.keys(doc).sort()) {
      if (!holds(canonicalJson({ [k]: doc[k] }).toLowerCase())) continue;
      const place = /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(k) && !holds(k.toLowerCase()) ? `${what} (${k})` : what;
      if (!out.includes(place)) out.push(place);
    }
  }
  return out;
}

export function copyName(name: string): string {
  return cleanName(`${cleanName(name, 249) || 'Untitled'} (copy)`);
}

/** The copy's folder name (N8): `/` and `:` become `-`, a leading `.` removed. */
export function folderName(name: string): string {
  return cleanName(name).replace(/[/:]/g, '-').replace(/^\.+/, '') || 'Untitled (copy)';
}

function meterOf(sig: string | null, fallback: CoreMeter): CoreMeter {
  const m = sig ? /^(\d+)\/(\d+)$/.exec(sig) : null;
  if (!m) return fallback;
  const num = Number(m[1]);
  const den = Number(m[2]);
  return num >= 1 && num <= 32 && [2, 4, 8, 16].includes(den) ? { num, den } : fallback;
}

/** v1's `midi_data` (beats from the clip start) as core notes (ticks: 48,000 a quarter). Velocity 0 becomes 1 (counted). */
export function notesFromMidiData(midi: string | null): { notes: Array<{ start: number; dur: number; pitch: number; vel: number }>; zeroVel: number; dropped: number } {
  let parsed: unknown;
  try {
    parsed = midi ? JSON.parse(midi) : [];
  } catch {
    return { notes: [], zeroVel: 0, dropped: 0 };
  }
  const out: Array<{ start: number; dur: number; pitch: number; vel: number }> = [];
  let zeroVel = 0;
  let dropped = 0;
  for (const n of Array.isArray(parsed) ? parsed : []) {
    const o = n as { pitch?: unknown; velocity?: unknown; startTime?: unknown; duration?: unknown };
    if (typeof o.pitch !== 'number' || typeof o.startTime !== 'number' || !Number.isFinite(o.startTime) || o.startTime < 0) {
      dropped += 1;
      continue;
    }
    const pitch = Math.round(o.pitch);
    if (pitch < 0 || pitch > 127) {
      dropped += 1;
      continue;
    }
    let vel = typeof o.velocity === 'number' ? Math.round(o.velocity) : 100;
    if (vel <= 0) {
      vel = 1;
      zeroVel += 1;
    }
    vel = Math.min(127, vel);
    const dur = Math.max(1, Math.round((typeof o.duration === 'number' && o.duration > 0 ? o.duration : 0) * TICKS_PER_QUARTER));
    out.push({ start: Math.round(o.startTime * TICKS_PER_QUARTER), dur, pitch, vel });
  }
  out.sort((a, b) => a.start - b.start || a.pitch - b.pitch || a.dur - b.dur || a.vel - b.vel);
  return { notes: out, zeroVel, dropped };
}

/** Every absolute path inside a JSON value, with its pointer (C9: path-valued panel data). */
export function pathsInValue(value: unknown, pointer = ''): Array<{ pointer: string; path: string }> {
  if (typeof value === 'string') return isPathString(value) ? [{ pointer, path: value }] : [];
  if (Array.isArray(value)) return value.flatMap((v: unknown, i: number) => pathsInValue(v, `${pointer}/${i}`));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => {
      const at = `${pointer}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`;
      // S-686 (album dry run 2, dark174-jul27): an object KEY can name a file too (mix-assets' durationCache keys its
      // entries by sample path): the same rule as a string value, so the value is left out and reported (D-452)
      return [...(isPathString(k) ? [{ pointer: at, path: k }] : []), ...pathsInValue(v, at)];
    });
  }
  return [];
}

/** An absolute path as the scan counts it (a string value or an object key). */
function isPathString(s: string): boolean {
  return s.startsWith('/') && s.length <= 4096 && !s.includes('\n');
}

function parseJson(s: string | null): unknown {
  if (s === null) return null;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

// ---- the core's value shapes (Command::decode is strict: every field present, as the model's encoders write them) --

/** A scene value of `scene.insert` (all fields; `{}` meta and data; mirrors a package fixture's intents.jsonl line). */
export function sceneValue(v: { id: string; name: string; lengthBars: number; meter: CoreMeter; chords?: CoreChords; key?: CoreKey | null }): Record<string, unknown> {
  return {
    buses: [],
    chords: v.chords ?? { locked: false, seed: null, segments: [] },
    data: {},
    id: v.id,
    key: v.key ?? null,
    kind: { type: 'scene' },
    lengthBars: v.lengthBars,
    levelDb: 0,
    meta: {},
    meter: { den: v.meter.den, num: v.meter.num },
    muted: false,
    name: v.name,
    tracks: [],
  };
}

/** A track value of `track.insert` (all fields; the clip goes beside it as params.clip and clipId names it). */
export function trackValue(v: {
  id: string; name: string; role: string | null; busId: string | null; levelDb: number; pan: number; muted: boolean; soloed: boolean;
  clipId: string; chain: unknown[]; audioClips?: unknown[];
  /** S-627: the lane placeholder (`$faderCurve` / `$derivedFaderCurve`); absent = no lane (the key is left out). */
  volumeAutomation?: Record<string, unknown>;
  /** S-674: the track's alternative group, the core's typed flat `altGroupId` / `altOrder`, both or neither (absent = none). */
  altGroup?: { id: string; order: number };
}): Record<string, unknown> {
  return {
    ...(v.altGroup ? { altGroupId: v.altGroup.id, altOrder: v.altGroup.order } : {}),
    ...(v.volumeAutomation ? { volumeAutomation: v.volumeAutomation } : {}),
    audioClips: v.audioClips ?? [],
    busId: v.busId,
    chain: v.chain,
    clipId: v.clipId,
    data: {},
    id: v.id,
    kind: 'midi',
    levelDb: v.levelDb,
    meta: {},
    muted: v.muted,
    name: v.name,
    pan: v.pan,
    role: v.role,
    soloed: v.soloed,
  };
}

// ---- the paths the snapshot names (the clone pass's input) --------------------------------------------------------------

/** Every source file the plan may use, named by the snapshot (R2-S6: the clone pass runs from these, after it): audio and sample tracks' files. */
export function collectCloneRequests(store: ReadonlyLegacyStore, projectId: string, opts: { userData?: string | null } = {}): CloneRequest[] {
  const out: CloneRequest[] = [];
  for (const a of store.select<AudioRow>(`SELECT * FROM audio_tracks WHERE project_id = ? AND ${LIVE_TRACK} ORDER BY track_index, created_at`, projectId)) {
    const p = a.processed_file_path || a.raw_file_path;
    if (p) out.push({ key: `audio:${a.id}`, source: p });
  }
  for (const s of store.select<SampleTrackRow>(
    `SELECT st.*, s.file_path, s.filename FROM sample_tracks st LEFT JOIN samples s ON s.id = st.sample_id
      WHERE st.project_id = ? AND COALESCE(st.binding_status, '') NOT IN ('deleted', 'orphaned') AND st.scene_id IS NOT NULL AND st.transition_id IS NULL
      ORDER BY st.created_at`,
    projectId
  )) {
    if (s.file_path) out.push({ key: `sample:${s.id}`, source: s.file_path });
  }
  // S-677: each live MIDI track's active freeze stem (the latest active row, as v1 reads it), after every other file
  // so the earlier files keep their ids. Read-only like every source: the clone pass copies it into <tmp>/files.
  for (const f of activeFreezes(store, projectId).values()) if (f.wav_path) out.push({ key: freezeCloneKey(f.track_id), source: f.wav_path });
  // S-680 (D-534 "Carry render as audio (Recommended)"): each live audio-content MIDI row's render (text2voice, SynthV,
  // stems, recorder: plugin_data `track:<id>:audio_file_path`, as v1's open restores it), after every other file.
  for (const r of audioContentRenders(store, projectId, opts.userData ?? null).values()) if (r.source) out.push({ key: renderCloneKey(r.trackId), source: r.source });
  // S-686: each sampler-marker row's panel sample (the drum panel's re-arm source), read-only like every source
  for (const [trackId, source] of panelSamples(store, projectId)) out.push({ key: panelSampleCloneKey(trackId), source: soundSource(source, opts.userData) });
  // Round 3 / D-452: a panel data value naming a file on this Mac is left out of the copy, so its file is never read.
  return out;
}

// ---- the plan ---------------------------------------------------------------------------------------------------------

export class Report {
  readonly notCarried = new Map<string, ReportItem>();
  readonly different = new Map<string, ReportItem>();
  readonly slotSources: StageAReport['slotSources'] = { freezeSnapshot: 0, edit: 0, db: 0, none: 0 };
  readonly hosts = new Map<string, HostNotCarried>();
  /** S-539: note a host the copy loses; one entry per (owner, plugin, dry, wet), its homes merged. */
  host(owner: string, plugin: string, raw: unknown, home: HostNotCarried['homes'][number]): void {
    const h = nonDefaultHost(raw);
    if (!h) return;
    const k = `${owner}\0${plugin}\0${ppm(h.dry)}\0${ppm(h.wet)}`;
    const e = this.hosts.get(k) ?? { owner, plugin, dry: h.dry, wet: h.wet, homes: [] };
    if (!e.homes.includes(home)) e.homes.push(home);
    this.hosts.set(k, e);
  }
  /** S1: every name of every item, each once, in order; rendered (bounded, with "… and N more") at the end. */
  private readonly names = new Map<string, string[]>();
  private note(map: Map<string, ReportItem>, kind: string, what: string, n: number, detail?: string): void {
    if (n <= 0) return;
    const it = map.get(what) ?? { what, count: 0 };
    it.count += n;
    map.set(what, it);
    if (detail) {
      const k = `${kind}\0${what}`;
      const list = this.names.get(k) ?? [];
      if (!list.includes(detail)) list.push(detail);
      this.names.set(k, list);
    }
  }
  not(what: string, n = 1, detail?: string): void {
    this.note(this.notCarried, 'not', what, n, detail);
  }
  diff(what: string, n = 1, detail?: string): void {
    this.note(this.different, 'diff', what, n, detail);
  }
  /** The items with their names: as many as fit in 2 KiB, then "… and N more" (never a silent cut). */
  items(kind: 'not' | 'diff'): ReportItem[] {
    const map = kind === 'not' ? this.notCarried : this.different;
    return [...map.values()]
      .map((it): ReportItem => {
        const list = this.names.get(`${kind}\0${it.what}`);
        if (!list || list.length === 0) return { ...it };
        let detail = '';
        let shown = 0;
        for (const name of list) {
          const next = detail ? `${detail}; ${name}` : name;
          if (next.length > 2048) break;
          detail = next;
          shown += 1;
        }
        if (shown < list.length) detail = `${detail}${detail ? '; ' : ''}… and ${list.length - shown} more`;
        return { ...it, detail };
      })
      .sort((a, b) => (a.what < b.what ? -1 : 1));
  }
}

interface SlotState {
  blob: string;
  encoding: StateEncoding;
}

interface SnapshotPluginLite {
  index: number;
  identifier?: string;
  name: string;
  type: string;
  enabled: boolean;
  utility: boolean;
  stateFormat: string;
  state?: string;
  host?: unknown;
  /** The legacy-engine itemID at capture (= the Edit PLUGIN `id`): v1's pairing key. */
  pluginId?: string;
}

/** `track_freezes.snapshot_json`'s chain (FreezeChainSnapshot v1/v2), read without its runtime module. */
export function parseSnapshotChain(json: string | null): SnapshotPluginLite[] | null {
  const v = parseJson(json) as { version?: unknown; chain?: unknown } | null;
  if (!v || typeof v !== 'object' || (v.version !== 1 && v.version !== 2) || !Array.isArray(v.chain)) return null;
  const out: SnapshotPluginLite[] = [];
  for (const p of v.chain as Array<Record<string, unknown>>) {
    if (typeof p.index !== 'number' || typeof p.name !== 'string' || typeof p.type !== 'string') return null;
    out.push({
      index: p.index,
      name: p.name,
      type: p.type,
      enabled: p.enabled !== false,
      utility: p.utility === true,
      stateFormat: typeof p.stateFormat === 'string' ? p.stateFormat : 'none',
      ...(typeof p.identifier === 'string' ? { identifier: p.identifier } : {}),
      ...(typeof p.state === 'string' ? { state: p.state } : {}),
      ...(p.host !== undefined ? { host: p.host } : {}),
      ...(typeof p.pluginId === 'string' ? { pluginId: p.pluginId } : {}),
    });
  }
  return out.sort((a, b) => a.index - b.index);
}

function attrStr(attrs: Record<string, unknown>, k: string): string {
  const v = attrs[k];
  return typeof v === 'string' ? v : '';
}

/** Build the plan. */
export function buildConvertPlan(inp: PlanInputs): BuiltPlan {
  const { store, projectId, runId } = inp;
  const table = new RemapTable(runId);
  const rep = new Report();
  const scan: ScanReport = emptyScanReport();
  /** S-718 AMEND: remapDeep with `what` in front of a key-collision refusal's place. */
  const remapIn = (what: string, v: unknown): unknown => {
    try {
      return remapDeep(v, table, scan);
    } catch (e: unknown) {
      throw e instanceof RemapKeyCollision ? e.within(what) : e;
    }
  };
  const blobs = new Map<string, Buffer>();
  const files: Record<string, string> = {};
  const intents: Intent[] = [];
  /** Round 3: entity data values, emitted after every scene and track exists. */
  const pendingData: Array<{ target: Record<string, unknown>; key: string; value: unknown; what: string }> = [];
  const sideFiles: SideFile[] = [];
  const blob = (b: Buffer): string => {
    const sha = sha256Hex(b);
    blobs.set(sha, b);
    return sha;
  };

  const project = store.select<ProjectRow>(`SELECT id, name, tempo, time_signature_num, time_signature_den, document_id FROM projects WHERE id = ?`, projectId)[0];
  if (!project) throw new Error('the project is not in the snapshot');
  const uuidInId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(project.id.toLowerCase());
  const newProjectId = table.add('project', project.id, uuidInId && uuidInId[0] !== project.id.toLowerCase() ? [uuidInId[0]] : []);

  // §2.1: tempo and meter.
  let tempo = typeof project.tempo === 'number' && Number.isFinite(project.tempo) ? project.tempo : DEFAULT_TEMPO;
  if (!isTempoInRange(tempo)) {
    rep.diff('tempo clamped to 20-300 bpm', 1, `${tempo} bpm`);
    tempo = clampEngineBpm(tempo);
  }
  if (tempo !== DEFAULT_TEMPO) intents.push({ command: 'project.setTempo', params: { bpm: tempo } });
  let meter: CoreMeter = { num: project.time_signature_num ?? 4, den: project.time_signature_den ?? 4 };
  if (!(meter.num >= 1 && meter.num <= 32 && [2, 4, 8, 16].includes(meter.den))) {
    rep.diff('an invalid time signature became 4/4', 1, `${String(project.time_signature_num)}/${String(project.time_signature_den)}`);
    meter = { num: 4, den: 4 };
  }
  if (meter.num !== 4 || meter.den !== 4) intents.push({ command: 'project.setMeter', params: { num: meter.num, den: meter.den } });
  const convertedFrom = {
    documentIdSha256: project.document_id ? sha256Hex(project.document_id) : null,
    legacyProjectIdSha256: sha256Hex(project.id),
    runId,
  };
  const pm = metaPatchIntent({ kind: 'project' }, { 'app.convertedFrom': convertedFrom });
  if (pm.ok) intents.push(pm.intent);

  // §2.2 S1: which rows exist at all.
  const count = (sql: string): number => (store.select<{ n: number }>(sql, projectId)[0]?.n ?? 0);
  for (const t of ['tracks', 'audio_tracks', 'sample_tracks']) {
    rep.not('deleted or orphaned rows (not carried)', count(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id = ? AND COALESCE(binding_status, '') IN ('deleted', 'orphaned')`));
    rep.not('tracks in the track pool (no scene)', count(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id = ? AND scene_id IS NULL AND COALESCE(binding_status, '') NOT IN ('deleted', 'orphaned')`));
    rep.not('legacy transition layers', count(`SELECT COUNT(*) AS n FROM ${t} WHERE project_id = ? AND transition_id IS NOT NULL AND COALESCE(binding_status, '') NOT IN ('deleted', 'orphaned')`));
  }
  rep.not('performance copies of scenes (deck clones)', count(`SELECT COUNT(*) AS n FROM loop_sections WHERE project_id = ? AND COALESCE(is_performance_clone, 0) = 1`));
  rep.diff('the decks start empty (deck contents are session state)');

  // §2.3 scenes.
  const scenes = store.select<SceneRow>(
    `SELECT * FROM loop_sections WHERE project_id = ? AND COALESCE(is_performance_clone, 0) = 0 ORDER BY position, created_at`,
    projectId
  );
  const sceneMeter = new Map<string, CoreMeter>();
  const sceneBars = new Map<string, number>();
  for (const s of scenes) table.add('scene', s.id);
  const nameOf = sceneNames(scenes);
  // S-710: every name the copy shows, checked for ids before the plan is returned (nameLeaks)
  const shownNames: Array<{ what: string; name: string }> = scenes.map((s, i) => ({ what: `scene ${i + 1}`, name: nameOf.get(s.id) as string }));
  scenes.forEach((s: SceneRow, i: number): void => {
    const id = table.get(s.id) as string;
    let bars = typeof s.length_bars === 'number' ? Math.round(s.length_bars) : 4;
    if (bars < 1 || bars > 256) {
      rep.diff('a scene length outside 1-256 bars was clamped', 1, `${(nameOf.get(s.id) as string)} (${String(s.length_bars)} bars)`);
      bars = Math.min(256, Math.max(1, bars));
    }
    const m = meterOf(s.time_signature, meter);
    sceneMeter.set(s.id, m);
    sceneBars.set(s.id, bars);
    // chords and key ride in the scene value (D-xx: scene.insert carries every field)
    let chords: CoreChords | undefined;
    let key: CoreKey | null = null;
    if (s.chord_progression_id) {
      const prog = store.select<{ key_tonic: string | null; key_mode: string | null; chords: string | null; bars_per_chord: number | null; locked: number | null; seed: number | null }>(
        `SELECT key_tonic, key_mode, chords, bars_per_chord, locked, seed FROM chord_progressions WHERE id = ? AND project_id = ?`,
        s.chord_progression_id,
        projectId
      )[0];
      if (prog) {
        const raw = parseJson(prog.chords);
        const list = (Array.isArray(raw) ? (raw as LegacyChordEntry[]) : []).filter((x) => x && typeof x.root === 'string');
        const conv = coreChordsFromLegacy(
          { key: prog.key_tonic ? { tonic: prog.key_tonic, mode: prog.key_mode } : null, chords: list, barsPerChord: prog.bars_per_chord ?? undefined, locked: prog.locked === 1, seed: prog.seed },
          { lengthBars: bars, meter: m }
        );
        if (conv.ok) {
          chords = { locked: conv.chords.locked, seed: conv.chords.seed, segments: conv.chords.segments };
          key = conv.key;
        } else {
          rep.not('chord progressions the core cannot hold', 1, conv.error);
          const k = coreKeyFromLegacy(prog.key_tonic ? { tonic: prog.key_tonic, mode: prog.key_mode } : null);
          if (k.ok) key = k.key;
        }
      }
    }
    intents.push({
      command: 'scene.insert',
      params: { clips: [], deckId: 'loop-a', index: i, scene: sceneValue({ id, name: (nameOf.get(s.id) as string), lengthBars: bars, meter: m, chords, key }) },
    });
    const set: Record<string, unknown> = {};
    if (s.color) set[META_REGISTRY.scene.color] = s.color;
    if (s.genre) set[META_REGISTRY.scene.genre] = s.genre;
    if (s.extracted_key || s.extracted_progression || s.extracted_bpm !== null) {
      set[META_REGISTRY.scene.extracted] = remapIn(`scene ${i + 1} chords`, { key: s.extracted_key, progression: parseJson(s.extracted_progression), bpm: s.extracted_bpm });
    }
    if (Object.keys(set).length > 0) {
      const p = metaPatchIntent({ kind: 'scene', id }, set);
      if (p.ok) intents.push(p.intent);
      else rep.not('scene meta over the core limits', 1, p.error);
    }
    if (s.contract_prompt) pendingData.push({ target: { kind: 'scene', id }, key: 'app/contractPrompt', value: s.contract_prompt, what: 'scene contract prompts' });
  });
  // transitions (after every scene exists): endpoints remapped; an endpoint not carried makes a plain scene.
  for (const s of scenes) {
    if (s.scene_type !== 'transition') continue;
    const from = s.transition_from_scene_id ? table.get(s.transition_from_scene_id) ?? null : null;
    const to = s.transition_to_scene_id ? table.get(s.transition_to_scene_id) ?? null : null;
    if ((s.transition_from_scene_id && !from) || (s.transition_to_scene_id && !to)) {
      rep.diff('a transition whose endpoint was not carried became a plain scene', 1, (nameOf.get(s.id) as string));
      continue;
    }
    const k = kindIntent(table.get(s.id) as string, { type: 'transition', from, to });
    if (k.ok) intents.push(k.intent);
  }

  // Edit copy: tracks by sasTrackId, panel bus folders by sasPanelBusId (`bus:<pluginId>:<sceneId>`, the app's own id).
  const editByTrack = new Map<string, EditJsonTrack>();
  const editByBus = new Map<string, EditJsonTrack>();
  for (const t of inp.edit?.tracks ?? []) {
    const sid = attrStr(t.attrs, 'sasTrackId').toLowerCase();
    if (sid) editByTrack.set(sid, t);
    const bid = attrStr(t.attrs, 'sasPanelBusId');
    if (bid) editByBus.set(bid, t);
  }
  if (!inp.edit) rep.not('the Edit copy (edit.json): instruments and states come from the DB only');

  // §2.5 panel buses: plugin_data scene key `panelBus`.
  const busOf = new Map<string, string>(); // `${pluginId}:${legacySceneId}` -> new bus id
  let busCount = 0;
  const busIndex = new Map<string, number>();
  /** S-677: the Duck knobs per new scene id, by new bus id (scene meta `app.busDuck`). */
  const busDuckMeta = new Map<string, Record<string, Record<string, unknown>>>();
  const busDuckOwner = new Map<string, string>();
  for (const b of store.select<PluginDataRow>(`SELECT id, plugin_id, scope, scope_id, key, value FROM plugin_data WHERE project_id = ? AND scope = 'scene' AND key = 'panelBus' ORDER BY plugin_id, scope_id`, projectId)) {
    if (!b.scope_id || !table.get(b.scope_id)) continue;
    const v = parseJson(b.value) as { volume?: unknown; muted?: unknown; soloed?: unknown; fx?: unknown; sidechain?: unknown; motion?: unknown } | null;
    if (!v || typeof v !== 'object') continue;
    const legacyBusId = `bus:${b.plugin_id}:${b.scope_id}`;
    // NIT: the bus as people read it ("the Drum bus"), panel-bus-label.ts
    const busOwner = `${panelBusLabel(b.plugin_id)} bus`;
    const id = table.add('bus', legacyBusId);
    busOf.set(`${b.plugin_id}:${b.scope_id}`, id);
    let level = typeof v.volume === 'number' && Number.isFinite(v.volume) ? v.volume : 0;
    if (level < -60 || level > 6) {
      rep.diff('a bus level outside -60..+6 dB was clamped', 1, `${busOwner} (${level} dB)`);
      level = Math.min(6, Math.max(-60, level));
    }
    const sid = table.get(b.scope_id) as string;
    const dsp = { ducker: 0, motion: 0 };
    const idx = busIndex.get(sid) ?? 0;
    busIndex.set(sid, idx + 1);
    intents.push({
      command: 'bus.insert',
      params: { sceneId: sid, index: idx, bus: { id, generatorType: cleanName(b.plugin_id, 64), levelDb: level, muted: v.muted === true, soloed: v.soloed === true, chain: busChain(legacyBusId, Array.isArray(v.fx) ? (v.fx as Array<Record<string, unknown>>) : [], editByBus.get(legacyBusId), table, rep, blob, busOwner, dsp) } },
    });
    busCount += 1;
    if (Array.isArray(v.fx) && v.fx.length > 0) {
      for (const e of v.fx as Array<Record<string, unknown>>) {
        if (e && typeof e === 'object') rep.host(busOwner, String(e.name ?? e.pluginId ?? 'FX'), e.host, 'panelBus');
      }
    }
    // S-677 follow-up (mgmt rulings): the Edit's Duck / Motion is carried whatever the blob says (v1 hears it); a
    // blob that names one the Edit copy does not hold is reported by name, never derived. A carried Duck keeps v1's
    // onsets: its knobs and the literal mark ride the scene's meta (S-573's ask), and nothing re-derives them.
    if (dsp.ducker > 0) {
      rep.diff(BUS_DUCK_CARRIED, 1, busOwner);
      const sc = v.sidechain && typeof v.sidechain === 'object' ? (v.sidechain as Record<string, unknown>) : null;
      const knobs: Record<string, unknown> = { literalOnsets: true };
      if (sc && typeof sc.source === 'string' && DUCK_SOURCE_NAMES.includes(sc.source)) knobs.source = sc.source;
      if (sc && typeof sc.length === 'string' && DUCK_LENGTH_NAMES.includes(sc.length)) knobs.length = sc.length;
      const m = busDuckMeta.get(sid) ?? {};
      m[id] = knobs;
      busDuckMeta.set(sid, m);
      busDuckOwner.set(id, busOwner);
    } else if (v.sidechain) rep.not(BUS_DUCK_NOT_IN_EDIT, 1, busOwner);
    if (dsp.motion > 0) rep.diff(BUS_MOTION_CARRIED, 1, busOwner);
    else if (v.motion) rep.not(BUS_MOTION_NOT_IN_EDIT, 1, busOwner);
  }
  for (const [sid, m] of busDuckMeta) {
    const p = metaPatchIntent({ kind: 'scene', id: sid }, { [META_REGISTRY.scene.busDuck]: m });
    if (p.ok) intents.push(p.intent);
    // the Ducks still carry with their onsets; only the knobs that made them are not kept: each bus by name
    else for (const busId of Object.keys(m)) rep.not(BUS_DUCK_KNOBS_NOT_KEPT, 1, busDuckOwner.get(busId) ?? 'a bus');
  }


  // S-627 (#29 A2, Q4): each scene's Animate records (the blob and v1's push record), and the lane each track carries.
  const sceneAnimate = new Map<string, SceneAnimate>();
  for (const d of store.select<PluginDataRow>(
    `SELECT id, plugin_id, scope, scope_id, key, value FROM plugin_data WHERE project_id = ? AND plugin_id = ? AND scope = 'scene' AND key IN (?, ?) ORDER BY id`,
    projectId,
    ANIMATE_PLUGIN_ID,
    ANIMATE_KEY,
    ANIMATE_PUSH_STATE_KEY
  )) {
    if (!d.scope_id) continue;
    const a = sceneAnimate.get(d.scope_id) ?? { blob: null, pushState: null };
    if (d.key === ANIMATE_KEY) a.blob = parseAnimateBlob(parseJson(d.value));
    else a.pushState = parsePushState(parseJson(d.value));
    sceneAnimate.set(d.scope_id, a);
  }
  const sceneRow = new Map<string, SceneRow>(scenes.map((s) => [s.id, s]));
  // v1's push used the transport's BPM, which is the project's tempo (unclamped: what v1 played)
  const v1Bpm = typeof project.tempo === 'number' && Number.isFinite(project.tempo) && project.tempo > 0 ? project.tempo : DEFAULT_TEMPO;
  const lanes: StageAReport['lanes'] = { derived: 0, user: 0, editedAfterPush: 0, fadeWithoutPushState: 0 };
  const laneFor = (legacyTrackId: string, legacySceneId: string, edit: EditJsonTrack | undefined, label: string): Record<string, unknown> | undefined => {
    const lane = readVolumeLane(edit?.plugins, label, rep);
    if (!lane) return undefined;
    const s = sceneRow.get(legacySceneId);
    const kind = classifyLane(lane, legacyTrackId, sceneAnimate.get(legacySceneId), sceneShape(s?.length_bars ?? null, s?.time_signature ?? null, v1Bpm));
    if (kind === 'derived') {
      lanes.derived += 1;
      return lanePlaceholder(lane.points, true);
    }
    lanes.user += 1;
    if (kind === 'edited-after-push') {
      lanes.editedAfterPush += 1;
      rep.diff(LANE_EDITED_AFTER_PUSH, 1, label);
    } else if (kind === 'fade-without-push-state') {
      lanes.fadeWithoutPushState += 1;
      rep.diff(LANE_FADE_WITHOUT_PUSH_STATE, 1, label);
    }
    return lanePlaceholder(lane.points, false);
  };

  const trackIndex = new Map<string, number>();
  const nextIndex = (legacyScene: string): number => {
    const n = trackIndex.get(legacyScene) ?? 0;
    trackIndex.set(legacyScene, n + 1);
    return n;
  };
  const trackMeta = (id: string, set: Record<string, unknown>): void => {
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(set)) if (v !== null && v !== undefined && v !== '') clean[k] = v;
    if (Object.keys(clean).length === 0) return;
    const p = metaPatchIntent({ kind: 'track', id }, clean);
    if (p.ok) intents.push(p.intent);
    else rep.not('track meta over the core limits', 1, p.error);
  };

  // §2.4 MIDI tracks.
  const midi = store.select<TrackRow>(`SELECT * FROM tracks WHERE project_id = ? AND ${LIVE_TRACK} ORDER BY track_index, created_at`, projectId).filter((t) => table.get(t.scene_id));
  const audio = store.select<AudioRow>(`SELECT * FROM audio_tracks WHERE project_id = ? AND ${LIVE_TRACK} ORDER BY track_index, created_at`, projectId).filter((t) => table.get(t.scene_id));
  const samples = store.select<SampleTrackRow>(
    `SELECT st.*, s.file_path, s.filename FROM sample_tracks st LEFT JOIN samples s ON s.id = st.sample_id
      WHERE st.project_id = ? AND COALESCE(st.binding_status, '') NOT IN ('deleted', 'orphaned') AND st.scene_id IS NOT NULL AND st.transition_id IS NULL ORDER BY st.created_at`,
    projectId
  ).filter((t) => table.get(t.scene_id));
  for (const t of [...midi, ...audio, ...samples]) table.add('track', t.id);
  // S-674 (coordination with the core's part A): a MIDI row's alternative group as the core's typed pair. v1 keeps it
  // scene-scoped (`alt_group_id` + `alt_group_order`, Migration 080; one id may repeat across scenes, harmlessly): the
  // group id gets a fresh id per legacy id, registered here so every later scan (arrangement documents, panel data)
  // remaps it the same way. Both or neither: a member with no order, or one outside 0-1023, is left out of its group;
  // a scene's groups past the core's 32 are left out, reported.
  const altOf = new Map<string, { id: string; order: number }>();
  const sceneGroups = new Map<string, Set<string>>();
  for (const t of midi) {
    if (!t.alt_group_id) continue;
    const label = cleanName(t.display_name) || 'Track';
    if (t.alt_group_order === null || t.alt_group_order === undefined) {
      rep.not(ALT_NO_ORDER, 1, label);
      continue;
    }
    if (!Number.isInteger(t.alt_group_order) || t.alt_group_order < 0 || t.alt_group_order > ALT_ORDER_MAX) {
      rep.not(ALT_ORDER_RANGE, 1, `${label} (${t.alt_group_order})`);
      continue;
    }
    const groups = sceneGroups.get(t.scene_id) ?? new Set<string>();
    const key = t.alt_group_id.toLowerCase();
    if (!groups.has(key) && groups.size >= ALT_GROUPS_PER_SCENE) {
      rep.not(ALT_GROUPS_OVER, 1, label);
      continue;
    }
    groups.add(key);
    sceneGroups.set(t.scene_id, groups);
    altOf.set(t.id, { id: table.add('altGroup', t.alt_group_id), order: t.alt_group_order });
  }

  // S-677: the active v1 freezes (the track's latest active row) and what else track_freezes holds.
  const freezes = activeFreezes(store, projectId);
  rep.not(FREEZE_INACTIVE, count(`SELECT COUNT(*) AS n FROM track_freezes WHERE project_id = ? AND is_active = 0`));
  rep.not(FREEZE_NOT_SYNTH, count(`SELECT COUNT(*) AS n FROM track_freezes WHERE project_id = ? AND is_active = 1 AND track_kind != 'synth'`));
  /** S-677: the `convert.freeze` intents, emitted after every other intent (the core's ADR 0012 amendment, step 3). */
  const freezeIntents: Intent[] = [];
  const frozenTracks: FrozenTrackName[] = [];
  /**
   * A frozen MIDI track's freeze, carried (S-677): its stem (the clone) and v1's clip gain as `convert.freeze`'s
   * params; the track itself is carried as a live one (pre-freeze flags, no audio clip) and stage B freezes it. Null
   * when the track goes live (D-455): no active freeze, or a stem that cannot be carried (reported by name and why).
   */
  const freezeCarryFor = (t: TrackRow, edit: EditJsonTrack | undefined, trackId: string, label: string): FreezeCarry | null => {
    const f = freezes.get(t.id);
    if (!f) return null;
    const live = (why: string): null => {
      rep.not(FREEZE_STEM_NOT_CARRIED, 1, `${label}: ${why}`);
      rep.diff(FREEZE_LIVE, 1, label);
      return null;
    };
    // D-527: only a stem that is missing or unreadable sends a frozen track live (D-455); anything else keeps it frozen
    if (sceneRow.get(t.scene_id)?.scene_type === 'transition') rep.diff(FREEZE_KEPT_TRANSITION, 1, label);
    const c = inp.clones.get(freezeCloneKey(t.id));
    if (!c || c.status !== 'cloned' || !c.fileId || !c.rel) {
      return live(c?.status === 'dataless' ? 'the stem is not downloaded (iCloud)' : c?.status === 'directory' ? 'the stem path is a folder' : 'the stem file is missing');
    }
    const ext = path.extname(c.rel).slice(1);
    if (!NATIVE_FORMATS.includes(ext)) return live(`the stem is not a WAV or AIFF (.${ext})`);
    const header = inp.fileHeader ? inp.fileHeader(c.rel) : null;
    if (!header || header.rate <= 0 || header.frames <= 0) return live('the stem is not a readable audio file');
    const frozenAt = frozenAtOf(f.created_at);
    if (!frozenAt) rep.diff(FREEZE_KEPT_NO_TIME, 1, label);
    // The Edit's clip is what v1 plays (S-620): its gain wins; the stem lands at 0, the whole file (v1's own add, and
    // the core's freeze swap), any other Edit placement reported. With no Edit clip, clip_gain_db.
    const dbGain = v1ClipGain(f.clip_gain_db);
    const carry = clipCarry(edit, header);
    if (carry.muted) rep.diff(FREEZE_KEPT_MUTED, 1, label);
    for (const what of carry.notCarried) rep.not(CLIP_ATTR_NOT_CARRIED, 1, `${label} (freeze stem): ${what}`);
    const gainDb = carry.clips > 0 ? carry.gainDb : dbGain;
    if (carry.clips > 0 && Math.abs(carry.gainDb - dbGain) > 1e-6) rep.diff(FREEZE_GAIN_DIFFERS, 1, `${label} (Edit ${carry.gainDb} dB, DB ${dbGain} dB)`);
    if (carry.startFrames > 0 || (carry.offsetFrames ?? 0) > 0 || carry.lengthFrames !== null) rep.diff(FREEZE_PLACEMENT, 1, label);
    if (c.viaSymlink) rep.diff('files read through a link (via symlink)', 1, path.basename(c.source));
    files[c.fileId] = c.rel;
    rep.diff(FREEZE_CARRIED, 1, label);
    return { trackId, clipId: table.add('audioClip', `freeze:${t.id}`), file: c.fileId, gainDb, freezeHash: V1_FREEZE_HASH, frozenAt: frozenAt ?? UNKNOWN_FROZEN_AT };
  };

  // A1: which Edit TRACK each row plays, as v1 binds them (engine-load.ts:1084-1103): the stamped sasTrackId first;
  // else, for a MIDI row (v1 binds scene tracks), the display name, only when it is unique on both sides (every live
  // MIDI row; every Edit TRACK) and the Edit track is not claimed by another row. An Edit TRACK with real plugins that
  // no row claims (an S-242 orphan, a track of a deleted row) is reported by name: its plugins are not carried.
  // v1's track pool (track-pool-service.ts:78-100): `__pool_*` tracks are transient session state that v1 deletes on
  // every open, so they are never bound, carried or reported.
  const editTracks = (inp.edit?.tracks ?? []).filter((t) => t.element === 'TRACK' && !attrStr(t.attrs, 'name').startsWith(POOL_TRACK_PREFIX));
  const claimedEdit = new Set<EditJsonTrack>();
  const rowEdit = new Map<string, EditJsonTrack>();
  for (const t of [...midi, ...audio, ...samples]) {
    const e = editByTrack.get(t.id.toLowerCase());
    if (e) {
      rowEdit.set(t.id, e);
      claimedEdit.add(e);
    }
  }
  // S-620 r2 (A4-A6): the level and pan v1 plays come through the track's LAST Volume & Pan: switched off it plays 0 dB
  // and centre (carried so, reported); more than one is reported; a pan law other than linear is not carried. Otherwise
  // the DB's level, and the DB's pan (the Edit's when the DB has none: audio_tracks has no pan column).
  const mixFor = (edit: EditJsonTrack | undefined, dbLevelDb: number, dbPan: number | null, label: string): { levelDb: number; pan: number } => {
    const vp = editVolumePan(edit);
    if (vp.count > 1) rep.diff(VP_MULTIPLE, 1, label);
    if (vp.last && !panLawIsLinear(vp.last.panLaw)) rep.not(PAN_LAW_NOT_CARRIED, 1, `${label}: panLaw=${vp.last.panLaw ?? ''}`);
    if (vp.last && !vp.last.enabled) {
      rep.diff(VP_DISABLED, 1, label);
      return { levelDb: 0, pan: 0 };
    }
    return { levelDb: dbLevelDb, pan: dbPan ?? (vp.last ? vp.last.pan : null) ?? 0 };
  };
  const dbNames = new Map<string, number>();
  for (const t of midi) dbNames.set(t.display_name, (dbNames.get(t.display_name) ?? 0) + 1);
  const editNames = new Map<string, number>();
  for (const e of editTracks) editNames.set(attrStr(e.attrs, 'name'), (editNames.get(attrStr(e.attrs, 'name')) ?? 0) + 1);
  for (const t of midi) {
    if (rowEdit.has(t.id)) continue;
    if (dbNames.get(t.display_name) !== 1 || editNames.get(t.display_name) !== 1) continue;
    const e = editTracks.find((x) => attrStr(x.attrs, 'name') === t.display_name && !attrStr(x.attrs, 'sasTrackId'));
    if (!e || claimedEdit.has(e)) continue;
    rowEdit.set(t.id, e);
    claimedEdit.add(e);
    rep.diff('tracks matched to the Edit by their name (no stamp), as v1 does', 1, cleanName(t.display_name) || 'Track');
  }
  for (const e of editTracks) {
    if (claimedEdit.has(e)) continue;
    const real = e.plugins.filter((p) => !FURNITURE_TYPES.includes(attrStr(p.attrs, 'type').toLowerCase()) && !SAS_NON_FX_TYPES.includes(attrStr(p.attrs, 'type')));
    if (real.length > 0) rep.not('Edit tracks no row claims (their plugins are not carried)', 1, `${cleanName(attrStr(e.attrs, 'name')) || 'track'} (${real.length} plugins)`);
  }

  // S-680: the renders of the audio-content rows, and each one as the track's one audio clip (or null, reported).
  const renders = audioContentRenders(store, projectId, null);
  const renderClipFor = (t: TrackRow, edit: EditJsonTrack | undefined, label: string): Record<string, unknown> | null => {
    const r = renders.get(t.id);
    const c = inp.clones.get(renderCloneKey(t.id));
    const why = !r ? 'no render is stored for it' : !c ? 'its render path cannot be resolved' : c.status === 'dataless' ? 'its render is not downloaded (iCloud)' : c.status !== 'cloned' ? 'its render file is missing' : null;
    if (why || !c || !c.fileId || !c.rel || !r) {
      rep.not(RENDER_NOT_CARRIED, 1, `${label}: ${why ?? 'its render could not be copied'}`);
      return null;
    }
    const ext = path.extname(c.rel).slice(1);
    if (!NATIVE_FORMATS.includes(ext) && !D453_FORMATS.includes(ext)) {
      rep.not(RENDER_NOT_CARRIED, 1, `${label}: the render is .${ext}`);
      return null;
    }
    if (D453_FORMATS.includes(ext)) rep.diff(`${ext.toUpperCase()} files become a WAV copy in the new project`, 1, path.basename(c.source));
    const header = inp.fileHeader ? inp.fileHeader(c.rel) : null;
    // the Edit's clip when it holds one (what v1 plays), else v1's own add: offset_samples at the cue rate (48 kHz without one)
    const carry = clipCarry(edit, header);
    let startFrames = carry.startFrames;
    let offsetFrames = carry.offsetFrames ?? 0;
    if (carry.clips === 0) {
      const db = dbPlacement(r.offsetSamples, r.cues, 48000);
      if (db) {
        if (!db.rateFromCues) rep.diff(PLACEMENT_UNCERTAIN, 1, `${label}: ${db.positionS > 0 ? `${db.positionS.toFixed(3)} s` : `skip ${db.sourceOffsetS.toFixed(3)} s`} at 48 kHz`);
        if (header && header.rate > 0) {
          startFrames = Math.round(db.positionS * header.rate);
          offsetFrames = Math.round(db.sourceOffsetS * header.rate);
        } else rep.not(CLIP_ATTR_NOT_CARRIED, 1, `${label}: offset_samples=${r.offsetSamples} (the render's rate is unknown)`);
      }
    }
    for (const what of carry.notCarried) rep.not(CLIP_ATTR_NOT_CARRIED, 1, `${label}: ${what}`);
    if (c.viaSymlink) rep.diff('files read through a link (via symlink)', 1, path.basename(c.source));
    files[c.fileId] = c.rel;
    rep.diff(RENDER_CARRIED, 1, label);
    const meta: Record<string, unknown> = {};
    const cues = r.cues;
    if (cues && Buffer.byteLength(canonicalJson(cues)) <= 1024) meta[META_REGISTRY.audioClip.cuePoints] = cues;
    return { $audioClip: { id: table.add('audioClip', `render:${t.id}`), file: c.fileId, startFrames: Math.max(0, startFrames), offsetFrames: Math.max(0, offsetFrames), lengthFrames: carry.lengthFrames, gainDb: carry.gainDb, meta, tileToScene: false } };
  };

  let zeroVel = 0;
  const zeroVelNames: string[] = [];
  for (const t of midi) {
    const id = table.get(t.id) as string;
    const sceneId = table.get(t.scene_id) as string;
    const clipId = table.add('clip', `clip:${t.id}`);
    const n = notesFromMidiData(t.midi_data);
    zeroVel += n.zeroVel;
    if (n.zeroVel > 0) zeroVelNames.push(`${cleanName(t.display_name) || 'Track'} (${n.zeroVel})`);
    rep.not('MIDI notes that are not readable (no pitch or start)', n.dropped);
    const edit = rowEdit.get(t.id);
    const label = cleanName(t.display_name) || 'Track';
    // S-680: an audio-content row (a generated vocal, a stem) plays its render, never an instrument (engine-load.ts
    // skips Surge XT for it); a carried render also stands in for its freeze (the same audio through the same chain)
    const audioContent = t.content_type === 'audio';
    const chain = trackChain(t, edit, inp, table, rep, blob, !audioContent, files, audioContent);
    const render = audioContent ? renderClipFor(t, edit, label) : null;
    const frozenRow = freezes.has(t.id);
    const fz = render ? null : freezeCarryFor(t, edit, id, label);
    // red team: KEPT only when the freeze carry kept it frozen; with neither render nor stem it is live and silent
    if (audioContent && frozenRow) rep.diff(render ? RENDER_FROZEN_LIVE : fz ? RENDER_FROZEN_KEPT : RENDER_FROZEN_SILENT, 1, label);
    if (fz) {
      freezeIntents.push(freezeIntent(fz));
      frozenTracks.push({ trackId: id, name: label, slots: slotNames(chain) });
    }
    intents.push({
      command: 'track.insert',
      params: {
        sceneId,
        index: nextIndex(t.scene_id),
        clip: { id: clipId, notes: n.notes },
        track: trackValue({
          id,
          name: cleanName(t.display_name) || 'Track',
          role: t.role ? cleanName(t.role, 64) : null,
          busId: t.plugin_id ? busOf.get(`${t.plugin_id}:${t.scene_id}`) ?? null : null,
          ...mixFor(rowEdit.get(t.id), typeof t.volume === 'number' ? sliderToDb(t.volume) : 0, typeof t.pan === 'number' ? Math.min(1, Math.max(-1, t.pan)) : 0, cleanName(t.display_name) || 'Track'),
          muted: t.muted === 1,
          soloed: t.soloed === 1,
          clipId,
          chain,
          ...(render ? { audioClips: [render] } : {}),
          volumeAutomation: laneFor(t.id, t.scene_id, edit, label),
          altGroup: altOf.get(t.id),
        }),
      },
    });
    trackMeta(id, {
      [META_REGISTRY.track.owner]: t.plugin_id,
      [META_REGISTRY.track.color]: t.color,
      [META_REGISTRY.track.locked]: t.locked === 1 ? true : null,
      [META_REGISTRY.track.layerFamily]: t.layer_family,
      [META_REGISTRY.track.seed]: t.seed,
      [META_REGISTRY.track.generationVersion]: t.generation_version,
      [META_REGISTRY.track.contentType]: t.content_type,
      [META_REGISTRY.track.sourceScene]: t.source_scene ? remapDeep(t.source_scene, table, scan) : null,
      [META_REGISTRY.track.importedFrom]: t.imported_from_track_id ? remapDeep(t.imported_from_track_id, table, scan) : null,
    });
    if (t.prompt) pendingData.push({ target: { kind: 'track', id }, key: 'app/prompt', value: t.prompt, what: 'track prompts' });
  }
  rep.diff('MIDI notes with velocity 0 now play at velocity 1', zeroVel, zeroVelNames.join(', ') || undefined);

  // Audio and sample tracks: ONE audio clip of the cloned file at the scene start, the rest of the file, never tiled
  // (S14, S-615). v1 plays a scene's audio clip once per scene loop: the timeline clip is the file's length with no
  // loop range (TrackManager::addAudioClip), the deck clone loops the whole scene and restarts it; a file shorter
  // than the scene leaves the rest of each loop silent, a longer one is cut at the scene end by the loop.
  const audioTrack = (legacy: { id: string; scene_id: string; display_name: string; volume: number | null; muted: number | null; soloed: number | null }, cloneKey: string, offset: number, pan: number | null, plugin: string | null, clipMeta: Record<string, unknown>, cues: unknown = null, joinBus = true): boolean => {
    const c = inp.clones.get(cloneKey);
    if (!c || c.status !== 'cloned' || !c.fileId || !c.rel) {
      rep.not(c?.status === 'dataless' ? 'files not downloaded (iCloud): open them in Finder first' : c?.status === 'directory' ? 'audio paths that are folders' : 'audio files that are missing', 1, `${cleanName(legacy.display_name) || 'Audio'}${c?.source ? `: ${path.basename(c.source)}` : ''}`);
      return false;
    }
    const ext = path.extname(c.rel).slice(1);
    if (!NATIVE_FORMATS.includes(ext) && !D453_FORMATS.includes(ext)) {
      rep.not(`audio files in an unsupported format (.${ext})`, 1, `${cleanName(legacy.display_name) || 'Audio'}: ${path.basename(c.source)}`);
      return false;
    }
    if (D453_FORMATS.includes(ext)) rep.diff(`${ext.toUpperCase()} files become a WAV copy in the new project`, 1, path.basename(c.source));
    files[c.fileId] = c.rel;
    const header = inp.fileHeader ? inp.fileHeader(c.rel) : null;
    const loops = loopedClipCount(rowEdit.get(legacy.id), header ? header.frames / header.rate : null);
    if (loops > 0) rep.diff(LOOP_NOT_CARRIED, loops, cleanName(legacy.display_name) || 'Audio');
    // S-620 (D-452): the v1 clip's own gain, start, length and offset; its audible attributes the core cannot carry
    const carry = clipCarry(rowEdit.get(legacy.id), header);
    const label = cleanName(legacy.display_name) || 'Audio';
    for (const what of carry.notCarried) rep.not(CLIP_ATTR_NOT_CARRIED, 1, `${label}: ${what}`);
    if (carry.clips > 1) rep.diff('audio tracks with more than one clip in the Edit: the first is carried (v1 plays one per scene)', 1, `${label} (${carry.differing && carry.differing.length > 0 ? `their ${carry.differing.join(', ')} differ` : 'gain, start, offset and length agree'})`);
    if (carry.muted) rep.diff(MUTED_CLIP_LEFT_OUT, 1, label);
    // S-620 r2 (A3): placement. The Edit's clip is what v1 plays (and bounced): its start/offset win. Only with no Edit
    // clip is the DB's SIGNED offset_samples read (positive = position, negative = head skip; cue rate, else 48 kHz),
    // converted to file frames; when both exist and disagree, the Edit's is carried and the difference reported.
    const cueRate = cueRateOf(cues);
    let startFrames = carry.startFrames;
    let offsetFrames = carry.offsetFrames ?? 0;
    const editSec = editClipSeconds(rowEdit.get(legacy.id));
    if (carry.clips > 0 && editSec) {
      // S-620 r4: the stored cue rate if there is one, else both engine rates: a disagreement only when none matches
      const rates = cueRate !== null ? [cueRate] : ENGINE_RATE_CANDIDATES;
      if (matchingRates(offset, editSec, rates).length === 0) rep.diff(PLACEMENT_DIFFERS, 1, `${label} (DB offset_samples ${offset}${cueRate !== null ? ` at ${cueRate} Hz` : ''}; Edit start ${editSec.start} s, offset ${editSec.offset} s)`);
    } else {
      // DB only: the cue rate, else the project's inferred engine rate, else 48 kHz, loud (D-403: never refused)
      const rate = cueRate ?? inferredRate ?? 48000;
      const db = dbPlacement(offset, cues, rate);
      if (db) {
        if (cueRate === null && inferredRate !== null) rep.diff(RATE_INFERRED, 1, `${label}: ${inferredRate} Hz`);
        if (cueRate === null && inferredRate === null) {
          const at = (r: number): string => {
            const d = dbPlacement(offset, null, r) as { positionS: number; sourceOffsetS: number };
            return d.positionS > 0 ? `${d.positionS.toFixed(3)} s` : `skip ${d.sourceOffsetS.toFixed(3)} s`;
          };
          rep.diff(PLACEMENT_UNCERTAIN, 1, `${label}: ${at(48000)} at 48 kHz, ${at(44100)} at 44.1 kHz`);
          uncertainPlacement = true;
        }
        if (header && header.rate > 0) {
          startFrames = Math.round(db.positionS * header.rate);
          offsetFrames = Math.round(db.sourceOffsetS * header.rate);
        } else rep.not(CLIP_ATTR_NOT_CARRIED, 1, `${label}: offset_samples=${offset} (the file's rate is unknown)`);
      }
    }
    const mix = mixFor(rowEdit.get(legacy.id), typeof legacy.volume === 'number' ? sliderToDb(legacy.volume) : 0, pan, label);
    if (c.viaSymlink) rep.diff('files read through a link (via symlink)', 1, path.basename(c.source));
    const id = table.get(legacy.id) as string;
    const clipId = table.derived('clip', `audio-track-clip:${legacy.id}`);
    const acId = table.add('audioClip', `audioClip:${legacy.id}`);
    intents.push({
      command: 'track.insert',
      params: {
        sceneId: table.get(legacy.scene_id) as string,
        index: nextIndex(legacy.scene_id),
        clip: { id: clipId, notes: [] },
        track: trackValue({
          id,
          name: cleanName(legacy.display_name) || 'Audio',
          role: null,
          busId: plugin && joinBus ? busOf.get(`${plugin}:${legacy.scene_id}`) ?? null : null,
          levelDb: mix.levelDb,
          pan: mix.pan,
          muted: legacy.muted === 1,
          soloed: legacy.soloed === 1,
          clipId,
          chain: trackChain({ id: legacy.id, display_name: legacy.display_name, instrument_plugin_id: null, preset_state: null }, rowEdit.get(legacy.id), inp, table, rep, blob, false, files),
          audioClips: carry.muted ? [] : [{ $audioClip: { id: acId, file: c.fileId, startFrames: Math.max(0, startFrames), offsetFrames: Math.max(0, offsetFrames), lengthFrames: carry.lengthFrames, gainDb: carry.gainDb, meta: clipMeta, tileToScene: false } }],
          volumeAutomation: laneFor(legacy.id, legacy.scene_id, rowEdit.get(legacy.id), label),
        }),
      },
    });
    trackMeta(id, { [META_REGISTRY.track.owner]: plugin });
    return true;
  };
  // S-620 r4: the project's engine rate, inferred from audio tracks whose Edit clip matches the DB's offset_samples at
  // exactly one candidate rate (no cue rate stored); used for the DB-only clips below.
  const votes = new Set<number>();
  for (const a of audio) {
    if (!a.offset_samples || cueRateOf(parseJson(a.cue_points_json)) !== null) continue;
    const e = editClipSeconds(rowEdit.get(a.id));
    if (!e) continue;
    const m = matchingRates(a.offset_samples, e, ENGINE_RATE_CANDIDATES);
    if (m.length === 1) votes.add(m[0] as number);
  }
  const inferredRate: number | null = votes.size === 1 ? ([...votes][0] as number) : null;
  if (votes.size > 1) rep.diff(RATE_CONFLICT, 1, [...votes].join(' Hz, ') + ' Hz');
  let uncertainPlacement = false;
  let audioCount = 0;
  for (const a of audio) {
    const meta: Record<string, unknown> = {};
    const cues = parseJson(a.cue_points_json);
    if (cues && Buffer.byteLength(canonicalJson(cues)) <= 1024) meta[META_REGISTRY.audioClip.cuePoints] = cues;
    if (a.description && Buffer.byteLength(a.description) <= 1024) meta[META_REGISTRY.audioClip.description] = a.description;
    if (audioTrack(a, `audio:${a.id}`, a.offset_samples ?? 0, null, a.plugin_id, meta, cues)) audioCount += 1; // S-620: pan from the Edit; signed offset_samples (A3)
  }
  // S-917: v1 kept a loop's owner by convention, not in a column: every `sample_tracks` row is the loops panel's
  // (loops-plugin-id.ts; v1 getPluginSampleTracks listed the scene's rows and its bus routed them). The copy says so
  // explicitly with `app.owner` (a core panel lists only the tracks it owns). D-725: a loop does NOT join the scene's
  // Loops bus (busId null, as in the album Steve accepted by ear; joining changes the sound and waits on a listen;
  // migration-repair `loops-bus` reports it). `app.sample` is NOT written: its sampleId is the v1 library row's id, and
  // the plan carries no legacy id (T6/T15); the panel lists such a loop by its name (core-sample-tracks.ts sampleInfoOf).
  let sampleCount = 0;
  for (const s of samples) {
    if (audioTrack(s, `sample:${s.id}`, 0, typeof s.pan === 'number' ? Math.min(1, Math.max(-1, s.pan)) : 0, LOOPS_PLUGIN_ID, {}, null, false)) sampleCount += 1;
  }

  if (uncertainPlacement) rep.diff(RATE_UNKNOWN_CHECK_BY_EAR, 1, cleanName(project?.name ?? '') || 'Project');

  // §2.7 arrangements (round 3): v1's own document from the snapshot's rows, fresh ids, carried by arrangement.insert.
  const sceneMap = new Map<string, string>();
  for (const sc of scenes) sceneMap.set(sc.id, table.get(sc.id) as string);
  const trackMap = new Map<string, string>();
  for (const t of [...midi, ...audio, ...samples]) trackMap.set(t.id, table.get(t.id) as string);
  const arrangementMap = new Map<string, string>();
  let arrangementCount = 0;
  // S-710: names by the S-695 rule; an embedded scene id reads as that scene's name in the copy
  const sceneNameByKey = new Map<string, string>(scenes.map((s) => [idKey(s.id), nameOf.get(s.id) as string]));
  let arrangementN = 0;
  // S-718: each carried document, for the legacy-id backstop (docLeaks) once the plan's legacy list is final
  const carriedDocs: Array<{ what: string; doc: Record<string, unknown> }> = [];
  for (const a of store.select<{ id: string }>(`SELECT id FROM arrangements WHERE project_id = ? AND deleted_at IS NULL ORDER BY created_at, id`, projectId)) {
    const legacyDoc = loadArrangementFrom(<T,>(sql: string, ...params: unknown[]): T[] => store.select<T>(sql, ...params), projectId, a.id);
    if (!legacyDoc) continue;
    arrangementN += 1;
    const pruned = pruneArrangement(legacyDoc, sceneMap, trackMap, rep);
    const docNames = nameArrangementDoc(pruned, arrangementN, sceneNameByKey);
    const newId = table.add('arrangement', a.id);
    const remapped = remapArrangementDoc(pruned, { arrangementId: newId, projectId: newProjectId, sceneIds: sceneMap, trackIds: trackMap });
    const doc = remapIn(`arrangement ${arrangementN}`, remapped) as Record<string, unknown>;
    doc.id = newId;
    doc.projectId = newProjectId;
    if (pathsInValue(doc).length > 0) {
      rep.not('arrangements naming files on this Mac (left out)');
      continue;
    }
    intents.push(arrangementInsertIntent(newId, blob(Buffer.from(canonicalJson(doc)))));
    shownNames.push(...docNames);
    carriedDocs.push({ what: `arrangement ${arrangementN}`, doc });
    arrangementMap.set(a.id, newId);
    arrangementCount += 1;
  }
  rep.not('arrangement history and sync state (the copy starts unsynced)', count(`SELECT COUNT(*) AS n FROM arrangement_ops WHERE project_id = ?`));

  // §2.7 panel data (round 3): project and scene scope → entity data values; arrangement scope → D28 side files.
  // D-452: a value that names a file on this Mac (an absolute path) is left out and reported, never carried.
  let leftOut = 0;
  /** S-718 AMEND: each panel-data target key's source row (plugin, scope id, key), for the case-collision refusal. */
  const dataRowOf = new Map<string, string>();
  for (const d of store.select<PluginDataRow>(`SELECT id, plugin_id, scope, scope_id, key, value FROM plugin_data WHERE project_id = ? AND key != 'panelBus' ORDER BY id`, projectId)) {
    if (d.scope === 'global') {
      rep.not('machine-wide panel settings (global scope)');
      continue;
    }
    if (d.scope === 'arrangement') {
      const scopeId = d.scope_id ? arrangementMap.get(d.scope_id) : undefined;
      if (!scopeId || !d.scope_id) {
        rep.not('panel data of an arrangement not carried');
        continue;
      }
      const r = remapArrangementScopedEntry({ pluginId: d.plugin_id, scopeId: d.scope_id, key: d.key, value: d.value }, arrangementMap, trackMap, sceneMap);
      const value = remapIn('arrangement panel data', parseJson(r.value));
      if (value === null || pathsInValue(value).length > 0) {
        leftOut += 1;
        continue;
      }
      sideFiles.push({ method: 'pluginData.put', params: { pluginId: d.plugin_id, scope: 'arrangement', scopeId, key: d.key, value } });
      continue;
    }
    const scope = d.scope === 'scene' ? 'scene' : 'project';
    if (scope === 'scene' && (!d.scope_id || !table.get(d.scope_id))) continue;
    const sceneTracks = scope === 'scene' ? midi.filter((t) => t.scene_id === d.scope_id).map((t) => t.id.toLowerCase()) : [];
    const mapped = mapLegacyPanelKey(d.plugin_id, scope, d.scope_id, d.key, sceneTracks);
    if (!mapped) continue;
    // S-539: a track's FX blob (sas.track-fx, `track:<id>:externalFx`) carries each insert's Dry/Wet: the value goes
    // verbatim as app data, but the core slot has none, so the sound loses it.
    const fxOf = /^track:([0-9a-fA-F-]{36}):externalFx$/.exec(d.key);
    if (d.plugin_id === 'sas.track-fx' && fxOf) {
      const owner = [...midi, ...audio, ...samples].find((t) => t.id.toLowerCase() === (fxOf[1] as string).toLowerCase())?.display_name ?? 'Track';
      const blobValue = parseJson(d.value) as { fx?: unknown } | null;
      if (blobValue && Array.isArray(blobValue.fx)) {
        for (const e of blobValue.fx as Array<Record<string, unknown>>) if (e && typeof e === 'object') rep.host(cleanName(owner) || 'Track', String(e.name ?? 'FX'), e.host, 'trackFx');
      }
    }
    // A key that names an entity (`track:<id>:…` kept on the project or another scene) is remapped like its value
    // (T15: no legacy id in any byte of the package).
    mapped.key = remapDeep(mapped.key, table, scan) as string;
    const target: Record<string, unknown> =
      mapped.target.kind === 'project' ? { kind: 'project' } : { kind: mapped.target.kind, id: table.get(mapped.target.id ?? '') ?? '' };
    if (target.kind !== 'project' && target.id === '') continue;
    // S-718 AMEND: two rows whose keys (or scene ids) differ only by the case of an id land on one target key: the
    // second would replace the first, so the run is refused, by place only
    const slotKey = `${canonicalJson(target)}\0${mapped.key}`;
    const raw = `${d.plugin_id}\0${d.scope_id ?? ''}\0${d.key}`;
    const seen = dataRowOf.get(slotKey);
    if (seen !== undefined && seen !== raw && seen.toLowerCase() === raw.toLowerCase()) throw new RemapKeyCollision('panel data (two rows)');
    dataRowOf.set(slotKey, raw);
    pendingData.push({ target, key: mapped.key, value: wrapForKey(mapped, remapIn('panel data', parseJson(d.value))), what: 'panel data' });
  }
  let dataCount = 0;
  const partsPut = new Set<string>();
  for (const v of pendingData) {
    if (v.value === null || v.value === undefined) continue;
    if (pathsInValue(v.value).length > 0) {
      leftOut += 1;
      continue;
    }
    // S-680 part 2: a value over the live app's 256 KiB has its large base64 fields offloaded (S-655), as the app
    // writes it; the parts are stored first by `convert.putData`, once the core serves it (PlanInputs.dataPut)
    let value: unknown = v.value;
    if (inp.dataPut) {
      const o = planOffload(v.value);
      for (const part of o.parts) {
        if (partsPut.has(part.ref)) continue;
        partsPut.add(part.ref);
        intents.push(dataPutIntent(blob(Buffer.from(JSON.stringify(part.part), 'utf8'))));
      }
      value = o.value;
    } else if (Buffer.byteLength(canonicalJson(v.value), 'utf8') > DATA_VALUE_MAX_BYTES) {
      rep.not(DATA_OVER_LIMIT, 1, v.key.split('/').pop() ?? v.key);
    }
    intents.push(setDataIntent(v.target, v.key, blob(Buffer.from(canonicalJson(value))), undoClassFor(v.key)));
    dataCount += 1;
  }
  rep.not('panel data values naming files on this Mac (left out)', leftOut);
  // S-677: each carried freeze after every intent that builds or changes a track (ADR 0012 amendment S-677, step 3).
  intents.push(...freezeIntents);

  // The project's notes: the journal side file (notes.md).
  const notes = store.select<{ body: string | null }>(`SELECT body FROM project_notes WHERE project_id = ?`, projectId)[0];
  if (notes?.body) sideFiles.unshift({ method: 'journal.put', params: { body: notes.body } });
  if (sideFiles.length > SIDE_FILES_MAX) {
    rep.not('side files over the 4,096 a plan holds', sideFiles.length - SIDE_FILES_MAX);
    sideFiles.length = SIDE_FILES_MAX;
  }
  rep.not('goals and memories', count(`SELECT COUNT(*) AS n FROM goals WHERE project_id = ?`) + count(`SELECT COUNT(*) AS n FROM memories WHERE project_id = ?`));
  rep.not('scene render settings', count(`SELECT COUNT(*) AS n FROM scene_render_configs WHERE project_id = ?`));
  rep.not('performance stacks', count(`SELECT COUNT(*) AS n FROM performance_stacks WHERE project_id = ?`));
  rep.not('checkpoints and undo history', count(`SELECT COUNT(*) AS n FROM checkpoints WHERE project_id = ?`) + count(`SELECT COUNT(*) AS n FROM undo_entries WHERE project_id = ?`));
  rep.not('plugin Dry/Wet settings the new engine cannot hold yet (hostNotCarried)', rep.hosts.size);
  if (scan.dangling > 0) rep.diff('references to things not in the copy (left as they were)', scan.dangling);
  for (const o of scan.opaque) rep.not('opaque value not scanned', 1, o);

  const report: StageAReport = {
    schema: STAGE_A_REPORT_SCHEMA,
    source: {
      nameShown: cleanName(project.name),
      documentIdSha256: convertedFrom.documentIdSha256,
      legacyProjectIdSha256: convertedFrom.legacyProjectIdSha256,
      snapshotSha: inp.snapshotSha,
      runId,
      takenAt: inp.takenAt,
    },
    carried: { scenes: scenes.length, tracks: midi.length, audioTracks: audioCount, sampleTracks: sampleCount, buses: busCount, arrangements: arrangementCount, dataValues: dataCount, sideFiles: sideFiles.length },
    notCarried: rep.items('not'),
    different: rep.items('diff'),
    slotSources: rep.slotSources,
    hostNotCarried: [...rep.hosts.values()].sort((a, b) => (a.owner + a.plugin < b.owner + b.plugin ? -1 : 1)),
    scan: { replaced: scan.replaced, dangling: scan.dangling, opaque: [...scan.opaque] },
    lanes,
  };
  const legacyIds = table.legacyIds();
  if (project.document_id) legacyIds.push(project.document_id);
  // S-710: a name that still holds an id stops the run here, with its place named, instead of failing T15 in stage B.
  // the list T15 gets (red team LOW): a short id it never scans for refuses nothing here either
  const planLegacyIds = planLegacyIdList(legacyIds);
  const leaks = nameLeaks(shownNames, planLegacyIds);
  if (leaks.length > 0) throw new Error(`${NAME_HOLDS_ID}: ${leaks.join(', ')}`);
  // S-718: any other doc string still holding a legacy id stops the run here too, by place (T15 names only the file)
  const docHits = docLeaks(carriedDocs, planLegacyIds);
  if (docHits.length > 0) throw new Error(`${DOC_HOLDS_ID}: ${docHits.join(', ')}`);
  const plan: ConvertPlan = {
    schema: PLAN_SCHEMA,
    runId,
    snapshotSha: inp.snapshotSha,
    project: { id: newProjectId, name: copyName(project.name) },
    intents,
    legacyIds: planLegacyIds,
    protectedRoots: [...new Set(inp.protectedRoots)].sort(),
    ...(sideFiles.length > 0 ? { sideFiles } : {}),
  };
  return { plan, files, blobs, report, frozenTracks };
}

/**
 * The document less what the copy does not carry: a variant on a scene not carried (with the instances that use it),
 * a lane, track state or row order of a track not carried, a scene gain of a scene not carried. Counted in the report.
 */
function pruneArrangement(doc: ArrangementDoc, scenes: ReadonlyMap<string, string>, tracks: ReadonlyMap<string, string>, rep: Report): ArrangementDoc {
  const out = JSON.parse(JSON.stringify(doc)) as ArrangementDoc & Record<string, unknown>;
  const dropped = new Set<string>();
  for (const [vid, v] of Object.entries(out.variants)) {
    if (!scenes.has(String(v.sceneId))) {
      dropped.add(vid);
      delete (out.variants as Record<string, unknown>)[vid];
      continue;
    }
    for (const tid of Object.keys(v.layers)) {
      if (!tracks.has(tid)) {
        delete (v.layers as Record<string, unknown>)[tid];
        rep.not('arrangement lanes of tracks not carried');
      }
    }
  }
  for (const [iid, inst] of Object.entries(out.instances)) {
    if (dropped.has(String(inst.variantId))) {
      delete (out.instances as Record<string, unknown>)[iid];
      rep.not('arrangement placements of scenes not carried');
    }
  }
  const ts = out.trackStates as Record<string, unknown> | undefined;
  if (ts) for (const k of Object.keys(ts)) if (!tracks.has(k)) delete ts[k];
  const sg = out.sceneGains as Record<string, unknown> | undefined;
  if (sg) for (const k of Object.keys(sg)) if (!scenes.has(k)) delete sg[k];
  const layout = out.layout as { sceneOrder?: string[]; trackOrder?: Record<string, string[]> } | undefined;
  if (layout?.sceneOrder) layout.sceneOrder = layout.sceneOrder.filter((x) => scenes.has(x));
  if (layout?.trackOrder) {
    for (const k of Object.keys(layout.trackOrder)) {
      if (!scenes.has(k)) delete layout.trackOrder[k];
      else layout.trackOrder[k] = (layout.trackOrder[k] ?? []).filter((x) => tracks.has(x));
    }
  }
  return out;
}

/** v1's DB markers for a sampler track (plugin-host-mixins/instrument.ts setTrackDrumKit / setTrackInstrumentSampler). */
export const SAMPLER_MARKERS: readonly string[] = ['sas.drum-sampler', 'sas.instrument-sampler'];

/** S-558: a legacy-engine built-in as the core's D22 slot, or reported by name with the reason (never guessed). */
function pushBuiltin(chain: unknown[], p: EditJsonPluginFull, legacySlotId: string, table: RemapTable, rep: Report, owner: string, enabled?: boolean): void {
  const name = attrStr(p.attrs, 'name') || attrStr(p.attrs, 'type') || 'built-in';
  const r = builtinSlot(p.attrs, table.add('slot', legacySlotId), enabled);
  if (!r.ok) {
    rep.not('built-in effects of the older project format not carried', 1, `${owner}: ${name}: ${r.why}`);
    return;
  }
  chain.push(r.slot);
  // NIT: a compressor keyed from another track (its sidechain trigger / source) loses that routing in the copy.
  const src = attrStr(p.attrs, 'sidechainSourceID');
  if (r.slot.builtin === 'compressor' && (r.slot.settings.sidechainTrigger === true || src !== '')) rep.not('compressor sidechain routing (not carried)', 1, `${owner}: ${name}`);
}

/** The S-332 default instrument as a legacy identity (a NULL instrument id, no Edit plugin). */
const DEFAULT_SURGE = { type: 'vst', filename: '/Library/Audio/Plug-Ins/VST3/Surge XT.vst3', uniqueId: '190e4fbd', uid: '', name: 'Surge XT', manufacturer: 'Surge Synth Team' };

/** A legacy id with every digit zero is no id (the core's S4: "a zero id is absent"). */
export function idOrAbsent(v: string): string {
  const t = v.trim().slice(0, 32);
  return /^(0x)?0*$/i.test(t) ? '' : t;
}

function legacyOf(p: EditJsonPlugin): Record<string, string> {
  const a = (k: string): string => (typeof p.attrs[k] === 'string' ? (p.attrs[k] as string) : '');
  return { type: a('type'), filename: a('filename'), uniqueId: idOrAbsent(a('uniqueId')), uid: idOrAbsent(a('uid')), name: a('name').slice(0, 1024), manufacturer: a('manufacturer').slice(0, 1024) };
}

/** v1's pool-track name prefix (track-pool-service.ts POOL_PREFIX; a parity test pins the two). */
export const POOL_TRACK_PREFIX = '__pool_';

/**
 * Report one plugin v1 holds but the copy drops, by whether v1 PLAYS it. The legacy engine processes only an enabled plugin
 * (the legacy PluginNode.cpp:179, 253); an enabled sampler clears the buffer and renders its own voices
 * (the legacy SamplerPlugin.cpp:294) and an enabled instrument downstream replaces the sound ahead of it (the S-042
 * note, plugin-host-impl.ts:2826-2830). So an enabled one is a real loss; a switched-off one v1 does not sound either.
 */
function reportDroppedPlayable(rep: Report, enabled: boolean, lost: string, silent: string, detail: string): void {
  if (enabled) rep.not(lost, 1, detail);
  else rep.diff(silent, 1, detail);
}
const UNHEARD_REPLACED = 'instruments and samplers v1 does not hear: a later one replaces their sound (dropped)';
const UNHEARD_OFF = 'instruments and samplers switched off beside the one v1 hears (v1 does not play them either; dropped)';
const SAMPLER_LOST = "samplers after the first slot that v1 still plays (only a track's first slot holds one)";
const SAMPLER_SILENT = 'samplers after the first slot, switched off (v1 does not play them either; dropped)';

export function isVst3Filename(f: string): boolean {
  return /\.vst3\/?$/i.test(f);
}

/**
 * S-569 AU9 (ADR 0012 C9, core a468c3d): an AudioUnit as C++ names it, by identifier (`AudioUnit:<category>/t,s,m`;
 * the core's own test, `filename.starts_with("AudioUnit:")`, case kept). Stage B resolves it through the AU scan
 * record by its three codes; an AU named by its `.component` bundle path is malformed to the core and stays a drop.
 */
export function isAuIdentifierFilename(f: string): boolean {
  return f.startsWith('AudioUnit:');
}

/** The external formats stage B resolves (VST3, and since S-569 AU9 an AU by identifier); anything else is dropped. */
export function isCarriedExternalFilename(f: string): boolean {
  return isVst3Filename(f) || isAuIdentifierFilename(f);
}

/** D-454, narrowed by S-569 AU9: the formats stage B cannot resolve (a VST2, an AU by bundle path, anything else). */
export const NOT_CARRIED_FORMAT = 'plugins that are not VST3 or AU (another format: dropped)';

/**
 * S-557: a panel bus's FX chain, as v1 plays it (docs/panel-bus.md §3: the Edit owns the chain's structure, the
 * `panelBus` blob owns each external's raw state re-apply and its enabled flag). In the Edit folder's order:
 *   - an external (`type="vst"`): its identity from the Edit plugin; its state the blob entry's `rawState` (matched by
 *     the engine's per-instance id = the Edit PLUGIN `id`), else the Edit's own `state`; enabled from the blob entry,
 *     else the Edit; a filename that is neither .vst3 nor an AU identifier is dropped and reported (D-454; S-569 AU9);
 *   - a legacy-engine built-in: the core's D22 slot (S-558); one the core does not model is reported by name, never silent;
 *   - furniture (volume, level): skipped.
 * A blob entry the Edit folder does not hold has nothing to name its plugin by: reported by name. Dry/Wet: S-539,
 * collected into hostNotCarried by the caller. Every state through the S-538 classifier.
 */
function busChain(
  legacyBusId: string,
  fx: ReadonlyArray<Record<string, unknown>>,
  folder: EditJsonTrack | undefined,
  table: RemapTable,
  rep: Report,
  blob: (b: Buffer) => string,
  owner: string,
  carried?: { ducker: number; motion: number }
): unknown[] {
  const name = (e: Record<string, unknown>): string => String(e.name ?? e.pluginId ?? 'FX');
  if (!folder) {
    for (const e of fx) rep.not('bus effects with no Edit copy to name them by (not carried)', 1, `${owner}: ${name(e)}`);
    return [];
  }
  const chain: unknown[] = [];
  const used = new Set<Record<string, unknown>>();
  for (const p of [...folder.plugins].sort((a, b) => a.position - b.position)) {
    const type = attrStr(p.attrs, 'type');
    const dsp = type === BUS_DUCKER_TYPE || type === BUS_MOTION_TYPE;
    if (FURNITURE_TYPES.includes(type.toLowerCase()) || (SAS_NON_FX_TYPES.includes(type) && !dsp)) continue;
    const pname = attrStr(p.attrs, 'name') || (type === BUS_DUCKER_TYPE ? 'Duck' : type === BUS_MOTION_TYPE ? 'Motion' : type) || 'FX';
    if (p.curves.length > 0) rep.not('plugin parameter automation (deferred)', p.curves.length, `${owner}: ${pname} (${p.curves.length})`);
    if (dsp) {
      // S-677 follow-up (D-521, D-452): the Duck and Motion v1 plays, as the core's literal slots, in the Edit's order
      const id = table.add('slot', `busfx:${legacyBusId}:${p.position}`);
      const on = attrStr(p.attrs, 'enabled') !== '0';
      if (type === BUS_DUCKER_TYPE) {
        const d = duckerSlot(p.attrs, id, on);
        chain.push(d.slot);
        if (d.dropped > 0) rep.not('bus duck onsets past the 65,536 a slot holds (left out)', d.dropped, owner);
        if (carried) carried.ducker += 1;
      } else {
        const m = motionSlot(p.attrs, id, on);
        chain.push(m.slot);
        if (m.anchors > 0) rep.not(BUS_MOTION_ANCHORS, 1, owner);
        if (carried) carried.motion += 1;
      }
      continue;
    }
    if (type !== 'vst') {
      // S-558: a legacy-engine built-in on the bus, as the core's D22 slot (a sampler never: only a track's first slot).
      if (type === 'sampler') reportDroppedPlayable(rep, attrStr(p.attrs, 'enabled') !== '0', SAMPLER_LOST, SAMPLER_SILENT, `${owner}: ${pname}`);
      else pushBuiltin(chain, p as EditJsonPluginFull, `busfx:${legacyBusId}:${p.position}`, table, rep, owner);
      continue;
    }
    // S3: the Edit folder's own Dry/Wet around the external (S-539)
    const dry = decimalAttr(p.attrs, 'dry');
    const wet = decimalAttr(p.attrs, 'wet');
    if (dry !== undefined || wet !== undefined) rep.host(owner, pname, { dry: dry ?? DEFAULT_HOST_MIX.dry, wet: wet ?? DEFAULT_HOST_MIX.wet }, 'edit');
    if (!isCarriedExternalFilename(attrStr(p.attrs, 'filename'))) {
      rep.not(NOT_CARRIED_FORMAT, 1, `${owner}: ${pname}`);
      continue;
    }
    const itemId = attrStr(p.attrs, 'id');
    const entry = fx.find((e) => !used.has(e) && itemId !== '' && String(e.pluginId ?? '') === itemId) ?? fx.find((e) => !used.has(e) && name(e) === pname);
    if (entry) used.add(entry);
    let state: SlotState | null = null;
    if (entry && typeof entry.rawState === 'string' && entry.rawState !== '') {
      const c = classifyRawStateText(entry.rawState);
      if (c.kind === 'state') state = { blob: blob(Buffer.from(c.text, 'utf8')), encoding: c.encoding };
      else if (c.kind === 'not-carried') rep.not('plugin states not carried (unrecognised)', 1, c.why);
    } else if (p.state && 'text' in p.state) {
      state = { blob: blob(Buffer.from(p.state.text, 'utf8')), encoding: 'juce-memoryblock' };
    }
    const enabled = entry ? entry.enabled !== false : attrStr(p.attrs, 'enabled') !== '0';
    chain.push({ $external: { id: table.add('slot', `busfx:${legacyBusId}:${p.position}`), enabled, legacy: legacyOf(p), state } });
  }
  for (const e of fx) if (!used.has(e)) rep.not('bus effects missing from the Edit copy (not carried)', 1, `${owner}: ${name(e)}`);
  return chain;
}

/** What a chain needs of a track row (MIDI, audio or sample). */
interface ChainTrack {
  id: string;
  display_name: string;
  instrument_plugin_id: string | null;
  preset_state: string | null;
  /** S-686: the row's role (a sampler re-armed from its panel sample takes openEnded from it, as v1's re-arm). */
  role?: string | null;
}

interface FrozenFlag {
  index: number;
  identifier?: string;
  name: string;
  enabled: boolean;
  /** The legacy-engine itemID at capture (= the Edit PLUGIN `id`). */
  pluginId?: string;
  /** Its snapshot entry (A3: the state comes from the entry the pairing consumed), when there is a snapshot. */
  snap?: SnapshotPluginLite;
}

/** `track_freezes.chain_state_json`'s chain (track-freeze-service.ts ChainStateEnvelope v1), read without its module. */
export function parseChainState(json: string | null): FrozenFlag[] | null {
  const v = parseJson(json) as { chain?: unknown } | null;
  if (!v || typeof v !== 'object' || !Array.isArray(v.chain)) return null;
  const out: FrozenFlag[] = [];
  for (const e of v.chain as Array<Record<string, unknown>>) {
    if (!e || typeof e.index !== 'number' || typeof e.enabled !== 'boolean') return null;
    out.push({
      index: e.index,
      name: typeof e.name === 'string' ? e.name : '',
      enabled: e.enabled,
      ...(typeof e.identifier === 'string' ? { identifier: e.identifier } : {}),
      ...(typeof e.pluginId === 'string' ? { pluginId: e.pluginId } : {}),
    });
  }
  return out;
}

/**
 * B1: a frozen chain's bypass flags. A freeze disables the chain in the Edit, so on a track with an active freeze the
 * ONLY owner of each slot's enabled flag is the snapshot (freeze-chain-snapshot.ts: "the snapshot's `enabled` is the
 * ONLY owner of bypass"), else chain_state_json. Paired as v1 pairs them (pairChain): the same index and identity,
 * else the identity, else (no identifier) the index. Null for an unfrozen track (the Edit's flag stands).
 */
function frozenFlags(store: ReadonlyLegacyStore, projectId: string, trackId: string): { snap: SnapshotPluginLite[] | null; flags: FrozenFlag[] | null } | null {
  const row = store.select<{ snapshot_json: string | null; chain_state_json: string | null }>(
    // S-677 NIT: the same row activeFreezes picks (synth only, latest, ties by id), so flags and stem agree
    `SELECT snapshot_json, chain_state_json FROM track_freezes WHERE track_id = ? AND project_id = ? AND is_active = 1 AND track_kind = 'synth' ORDER BY created_at DESC, id LIMIT 1`,
    trackId,
    projectId
  )[0];
  if (!row) return null;
  const snap = parseSnapshotChain(row.snapshot_json);
  const flags: FrozenFlag[] | null = snap
    ? snap.map((s) => ({ index: s.index, name: s.name, enabled: s.enabled, snap: s, ...(s.identifier ? { identifier: s.identifier } : {}), ...(s.pluginId ? { pluginId: s.pluginId } : {}) }))
    : parseChainState(row.chain_state_json);
  return { snap, flags };
}

/** The decimal number an Edit attribute holds (no 0x, no exponent), or undefined. */
export function decimalAttr(attrs: Record<string, unknown>, k: string): number | undefined {
  const v = attrs[k];
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return /^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(t) ? Number(t) : undefined;
}

/**
 * A track's chain (MIDI, and since B3 audio and sample tracks, which have no instrument slot): v1's instrument
 * decision (S3) for a MIDI track, then every effect in the Edit's chain order (externals as $external, the legacy engine
 * built-ins as the core's D22 slot); states by C3's source order; on a frozen track every enabled flag from the freeze
 * (B1). Everything not carried is reported with the track's and the plugin's names.
 */
function trackChain(
  t: ChainTrack,
  edit: EditJsonTrack | undefined,
  inp: PlanInputs,
  table: RemapTable,
  rep: Report,
  blob: (b: Buffer) => string,
  withInstrument: boolean,
  files: Record<string, string>,
  /** S-680: a MIDI row of audio content (a vocal render): no instrument, and its freeze is reported by the caller. */
  audioContent = false
): unknown[] {
  const plugins = edit?.plugins ?? [];
  const owner = cleanName(t.display_name) || 'Track';
  const pname = (p: EditJsonPlugin): string => attrStr(p.attrs, 'name') || attrStr(p.attrs, 'type') || 'plugin';
  const vst = plugins.filter((p) => attrStr(p.attrs, 'type') === 'vst');
  const external = vst.filter((p) => isCarriedExternalFilename(attrStr(p.attrs, 'filename')));
  for (const p of vst) if (!isCarriedExternalFilename(attrStr(p.attrs, 'filename'))) rep.not(NOT_CARRIED_FORMAT, 1, `${owner}: ${pname(p)}`);
  const frozen = frozenFlags(inp.store, inp.projectId, t.id);
  const pairedFx = new Set<EditJsonPlugin>();
  const snap = frozen?.snap ?? null;
  // B1 / A2: a frozen slot's flag (and A3 its state) from the freeze entry v1 pairs it with (freeze-chain-snapshot.ts
  // pairChain :649-665): the itemID (Edit PLUGIN `id` = the entry's pluginId) first, then v1's identity (identityKey
  // :288: `ext:<identifier>` for an external with one, else `int:<name>`; a built-in by the engine's display name, Edit
  // built-ins carrying no name), the same slot first, then anywhere; duplicates consumed in order. Unpaired: reported.
  const consumed = new Set<FrozenFlag>();
  const pairing = new Map<EditJsonPlugin, FrozenFlag | null>();
  let unreadable = false;
  const identityOf = (p: EditJsonPlugin): string => {
    const type = attrStr(p.attrs, 'type');
    const id = type === 'vst' ? editPluginIdentifier(p) : undefined;
    if (id) return `ext:${id}`;
    return `int:${attrStr(p.attrs, 'name') || BUILTIN_DISPLAY_NAMES[type] || type}`;
  };
  const flagKey = (f: FrozenFlag): string => (f.identifier ? `ext:${f.identifier}` : `int:${f.name}`);
  const pairOf = (p: EditJsonPlugin): FrozenFlag | null => {
    if (!frozen?.flags) return null;
    if (pairing.has(p)) return pairing.get(p) ?? null;
    const flags = frozen.flags.filter((f) => !consumed.has(f));
    const itemId = attrStr(p.attrs, 'id');
    const key = identityOf(p);
    const hit =
      (itemId !== '' ? flags.find((f) => f.pluginId === itemId) : undefined) ??
      flags.find((f) => f.index === p.position && flagKey(f) === key) ??
      flags.find((f) => flagKey(f) === key) ??
      null;
    if (hit) consumed.add(hit);
    pairing.set(p, hit);
    return hit;
  };
  const enabledOf = (p: EditJsonPlugin): boolean => {
    if (!frozen) return attrStr(p.attrs, 'enabled') !== '0';
    const hit = pairOf(p);
    if (hit) return hit.enabled;
    unreadable = true;
    return true;
  };
  // S-677: a frozen MIDI track's freeze is carried (or reported live) by its caller; any other kind arrives live.
  if (frozen && !withInstrument && !audioContent) rep.diff(FREEZE_LIVE, 1, owner);
  // S-539: Dry/Wet around each external, as the Edit copy and a freeze snapshot hold it (attributes `dry` / `wet`).
  for (const p of vst) {
    const dry = decimalAttr(p.attrs, 'dry');
    const wet = decimalAttr(p.attrs, 'wet');
    if (dry !== undefined || wet !== undefined) rep.host(owner, pname(p), { dry: dry ?? DEFAULT_HOST_MIX.dry, wet: wet ?? DEFAULT_HOST_MIX.wet }, 'edit');
  }
  for (const sp of snap ?? []) if (!sp.utility) rep.host(owner, sp.name, sp.host, 'freezeSnapshot');
  // §2.6: the fader's own curves (volume lane, pan, others) are read where the track value is made (S-627, laneFor).
  // S2: automation on any plugin but the fader: deferred (D-436), counted per plugin by name.
  for (const p of plugins) {
    if (p.curves.length > 0 && attrStr(p.attrs, 'type') !== 'volume') rep.not('plugin parameter automation (deferred)', p.curves.length, `${owner}: ${pname(p)} (${p.curves.length})`);
  }
  const stateOf = (p: EditJsonPluginFull | null, allowDb: boolean): SlotState | null => {
    // A3: the snapshot entry the pairing consumed (duplicates positional, as v1), never a fresh lookup.
    const paired = p && frozen ? pairOf(p) : null;
    const fromSnap = paired?.snap && !paired.snap.utility ? paired.snap : undefined;
    if (fromSnap) {
      const c = classifySnapshotState(fromSnap.stateFormat, fromSnap.state);
      if (c.kind === 'state') {
        rep.slotSources.freezeSnapshot += 1;
        return { blob: blob(Buffer.from(c.text, 'utf8')), encoding: c.encoding };
      }
      if (c.kind === 'not-carried') {
        // The first source in C3's order is unreadable: no state, never another source in its place (no guess).
        rep.not('plugin states not carried (unrecognised)', 1, `${owner}: ${fromSnap.name}: ${c.why}`);
        rep.slotSources.none += 1;
        return null;
      }
    }
    if (p?.state) {
      if ('text' in p.state) {
        rep.slotSources.edit += 1;
        return { blob: blob(Buffer.from(p.state.text, 'utf8')), encoding: 'juce-memoryblock' };
      }
      const bytes = inp.readEditBlob?.(p.state.blob) ?? null;
      if (bytes) {
        rep.slotSources.edit += 1;
        return { blob: blob(bytes), encoding: 'juce-memoryblock' };
      }
    }
    if (allowDb && t.preset_state) {
      // S-538: the column is v1's wrapper {pluginState, stateType}; the blob is its state text, by its own type.
      const c = classifyPresetState(t.preset_state);
      if (c.kind === 'state') {
        rep.slotSources.db += 1;
        return { blob: blob(Buffer.from(c.text, 'utf8')), encoding: c.encoding };
      }
      if (c.kind === 'not-carried') rep.not('plugin states not carried (unrecognised)', 1, `${owner}: ${c.why}`);
    }
    rep.slotSources.none += 1;
    return null;
  };

  const chain: unknown[] = [];
  let instrumentPos: number | null = null;
  let heardEnabled = false; // the source v1 hears is on: what plays ahead of it is replaced (silent in v1)
  let stalePos: number | null = null;
  const zombieIdx = new Set<number>();
  if (withInstrument) {
    const decision = decideInstrument(plugins, t.instrument_plugin_id, inp.instrumentView);
    const editSampler = plugins.find((p) => attrStr(p.attrs, 'type') === 'sampler');
    const marker = SAMPLER_MARKERS.includes(t.instrument_plugin_id ?? '');
    // What v1 HEARS (D-403 parity). v1 keeps the restored chain as it is: a sampler-marker track first, loading nothing
    // (engine-load.ts:2130-2150), else a rack that already carries an instrument reuses the first one and removes
    // nothing (S-040, :2160-2190; the S-042 sweep runs only on a swap, plugin-host-impl.ts:2826). The legacy engine runs only
    // enabled plugins (the legacy PluginNode.cpp:179, 253); an enabled sampler clears the buffer and renders its own
    // voices (the legacy SamplerPlugin.cpp:294) and an enabled instrument downstream replaces the sound ahead of it. So
    // the sound source v1 hears is the LAST enabled source (sampler or VST3 instrument) in the chain: that one is
    // carried as chain[0]; every other source is reported as a difference v1 does not hear either. With none enabled
    // (a frozen or switched-off track) the first source is carried with its own flag. (An instrument in a format stage
    // B cannot resolve is a D-454 drop, reported above, and is not a candidate; an AU by identifier is a candidate
    // since S-569 AU9.)
    const view = inp.instrumentView;
    const isSource = (p: (typeof plugins)[number]): boolean =>
      attrStr(p.attrs, 'type') === 'sampler' || (external.includes(p) && (view.instrumentIds.has(editPluginIdentifier(p) ?? '') || view.instrumentNames.has(attrStr(p.attrs, 'name'))));
    const v1KeepsChain = marker || decision.plan.kind === 'reuse' || (editSampler !== undefined && !t.instrument_plugin_id);
    if (v1KeepsChain) {
      const sources = [...plugins].sort((x, y) => x.position - y.position).filter(isSource);
      const enabledSources = sources.filter((p) => enabledOf(p));
      const heard = enabledSources[enabledSources.length - 1] ?? sources[0];
      if (!heard) {
        // no carriable source: a sampler-marker track whose Edit holds none is reported and keeps an empty sampler;
        // a reused instrument of a dropped format is already reported by name as a D-454 drop (the track arrives without it)
        if (marker || decision.plan.kind !== 'reuse') {
          // S-686: v1 loads an empty Sampler for a marker row (engine-load.ts) and the drum panel's re-arm points it at
          // `track:<id>:samplePath` (drum-kit-service.ts applyDrumKit restore -> PluginManager::setSamplerSingleSound):
          // ONE sound, root 60, keys 0-127, openEnded unless the role honours note-off (open hats). The copy does that
          // with the sample's read-only clone; with none it keeps the empty sampler, reported.
          const armed = marker ? panelSampleZone(t, inp, files) : null;
          if (armed) rep.diff(SAMPLER_REARMED, 1, `${owner}: ${armed.name}`);
          else rep.not('sampler tracks with no sampler in the Edit copy (no sounds to carry)', 1, owner);
          chain.push({ type: 'sampler', id: table.add('slot', `slot:${t.id}:sampler`), enabled: true, zones: armed ? [armed.zone] : [] });
        }
      } else {
        instrumentPos = heard.position;
        heardEnabled = enabledOf(heard);
        if (attrStr(heard.attrs, 'type') === 'sampler') {
          // the core's sampler keeps the instrument (never Surge). S-559: its zones from the Edit sampler's SOUNDs, each
          // file a $file of its read-only copy in <tmp>/files; every sound left out is reported by track name with why.
          const zones = samplerZones(heard, owner, inp, rep, files);
          chain.push({ type: 'sampler', id: table.add('slot', `slot:${t.id}:${heard.position}`), enabled: enabledOf(heard), zones });
        } else {
          // S-307: v1 applies the DB preset only to the instrument it reuses, and only when that is the DB's instrument
          const reused = decision.plan.kind === 'reuse' && !marker && decision.plan.instrument.index === heard.position;
          chain.push({ $external: { id: table.add('slot', `slot:${t.id}:${heard.position}`), enabled: enabledOf(heard), legacy: legacyOf(heard), state: stateOf(heard, reused && decision.dbPresetFits) } });
          if (reused && !decision.dbPresetFits) rep.diff("instruments that differ from the DB record: the Edit copy's instrument is used", 1, owner);
        }
        for (const p of sources) {
          if (p === heard) continue;
          zombieIdx.add(p.position);
          if (enabledOf(p)) rep.diff(UNHEARD_REPLACED, 1, `${owner}: ${pname(p)} (v1 hears ${pname(heard)})`);
          else rep.diff(UNHEARD_OFF, 1, `${owner}: ${pname(p)}`);
        }
      }
    } else {
      // S5: a sampler left in the Edit behind a DB instrument that is not a sampler is stale: never inserted.
      if (editSampler) {
        rep.not('samplers left in the Edit behind the track\'s instrument (not carried)', 1, owner);
        stalePos = editSampler.position; // skipped; the real instrument (the DB's) is not in the Edit, so nothing is "ahead" of it
      }
      // v1 loads the DB's instrument (NULL: the default Surge XT, S-332).
      if (!t.instrument_plugin_id) rep.diff('tracks with no instrument get the default Surge XT', 1, owner);
      else rep.not('instruments named only by the DB (not in the Edit copy)', 1, owner);
      if (!t.instrument_plugin_id) chain.push({ $external: { id: table.add('slot', `slot:${t.id}:instrument`), enabled: true, legacy: DEFAULT_SURGE, state: stateOf(null, true) } });
    }
  }
  // The effects in the Edit's chain order: externals and (S-558) the legacy engine built-ins as the core's D22 slot.
  for (const p of [...plugins].sort((a, b) => a.position - b.position)) {
    if (p.position === instrumentPos || p.position === stalePos || zombieIdx.has(p.position)) continue;
    const type = attrStr(p.attrs, 'type');
    if (FURNITURE_TYPES.includes(type.toLowerCase()) || SAS_NON_FX_TYPES.includes(type)) continue;
    const before = chain.length;
    // D-403 (mgmt 11-12): an effect ahead of the source v1 hears is replaced by it (silent in v1). The core puts the
    // instrument at chain[0], so it is carried after it SWITCHED OFF, its state kept: it sounds like v1, nothing lost.
    const silentAhead = heardEnabled && instrumentPos !== null && p.position < instrumentPos;
    const on = silentAhead ? false : enabledOf(p);
    if (type === 'vst') {
      if (!isCarriedExternalFilename(attrStr(p.attrs, 'filename'))) continue; // reported above, by name (D-454)
      chain.push({ $external: { id: table.add('slot', `slot:${t.id}:${p.position}`), enabled: on, legacy: legacyOf(p), state: stateOf(p, false) } });
    } else if (type === 'sampler') {
      reportDroppedPlayable(rep, enabledOf(p), SAMPLER_LOST, SAMPLER_SILENT, `${owner}: ${pname(p)}`);
    } else {
      pushBuiltin(chain, p, `slot:${t.id}:${p.position}`, table, rep, owner, on);
    }
    // NIT: an effect ahead of the instrument in the Edit plays after it in the core (the instrument is chain[0]); when
    // the instrument v1 hears is on, that effect was silent in v1 and arrives switched off.
    if (chain.length > before && silentAhead) rep.diff('effects ahead of the instrument were silent in v1; carried switched off', 1, `${owner}: ${pname(p)}`);
    else if (chain.length > before && instrumentPos !== null && p.position < instrumentPos) rep.diff('effects ahead of the instrument now play after it', 1, `${owner}: ${pname(p)}`);
  }
  if (unreadable) rep.not("frozen tracks whose bypass flags could not be read (their effects carried on)", 1, owner);
  // v1's track-FX blob (sas.track-fx `track:<id>:externalFx`), mirrored (track-external-fx-service.ts:4-20, 258-320):
  //   - an insert the Edit restored is paired (its itemID = the Edit PLUGIN `id`, else its identifier) and keeps the
  //     Edit's state: v1 NEVER replays the blob's rawState over it (S-023 / D-013); on a frozen track the snapshot's
  //     (freeze-chain-snapshot.ts ~753, ~961) — exactly the order stateOf already follows;
  //   - an entry the chain lacks is REBUILT by v1 from the blob (fx-rebuild-apply.ts: rawState, host, bypass). Its entry
  //     holds no file name, which the core resolves a plugin by ($external.legacy), so it is reported by name, never
  //     S-559: now carried at the chain tail by its plugin identifier in $external.legacy.
  for (const e of trackFxBlobEntries(inp, t.id)) {
    const fxOnly = vst.filter((p) => p.position !== instrumentPos && !zombieIdx.has(p.position)); // filterExternalFx: never the instrument
    const hit = fxOnly.find((p) => !pairedFx.has(p) && ((e.pluginId !== '' && attrStr(p.attrs, 'id') === e.pluginId) || (e.identifier !== '' && editPluginIdentifier(p) === e.identifier)));
    if (hit) {
      pairedFx.add(hit);
      continue;
    }
    // S-559: v1 rebuilds it at the chain tail from the blob (fx-rebuild-apply.ts: rawState, host, bypass); the core now
    // resolves a plugin by its plugin identifier. Host: hostNotCarried (S-539). A miss is the core's droppedSlots.
    if (e.identifier === '') {
      rep.not('track effects v1 rebuilds from its FX blob with no identifier (not carried)', 1, `${owner}: ${e.name}`);
      continue;
    }
    let state: SlotState | null = null;
    if (e.rawState !== '') {
      const c = classifyRawStateText(e.rawState);
      if (c.kind === 'state') state = { blob: blob(Buffer.from(c.text, 'utf8')), encoding: c.encoding };
      else if (c.kind === 'not-carried') rep.not('plugin states not carried (unrecognised)', 1, `${owner}: ${e.name}: ${c.why}`);
    }
    chain.push({ $external: { id: table.add('slot', `trackfx:${t.id}:${e.index}`), enabled: e.enabled, legacy: { juceIdentifier: e.identifier.slice(0, 1024) }, state } });
    rep.diff('track effects rebuilt from their FX blob, as v1 does (at the chain end)', 1, `${owner}: ${e.name}`);
  }
  // S-677 / D-526: an unfreeze must bring back each plugin WITH its preset, so on a frozen track every external carried
  // with no state is named (it would come back on its default), never left silent.
  if (frozen) {
    for (const slot of chain) {
      const ext = (slot as { $external?: { state?: unknown; legacy?: { name?: unknown; juceIdentifier?: unknown } } }).$external;
      if (!ext || ext.state) continue;
      const pn = typeof ext.legacy?.name === 'string' && ext.legacy.name !== '' ? ext.legacy.name : typeof ext.legacy?.juceIdentifier === 'string' ? ext.legacy.juceIdentifier : 'plugin';
      rep.not(FROZEN_STATE_NOT_CARRIED, 1, `${owner}: ${pn}`);
    }
  }
  return chain;
}

/** v1's SamplerPlugin limits (the legacy SamplerPlugin.cpp:185-187: jlimit(0, 127, static_cast<int>(…))). */
function noteOf(v: unknown, def: number): number {
  const n = typeof v === 'string' && /^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(v.trim()) ? Math.trunc(Number(v)) : def;
  return Math.min(127, Math.max(0, n));
}

/** The caps of the core's sampler (ZONES_PER_SAMPLER). */
export const ZONES_PER_SAMPLER = 128;

/**
 * S-559 (ADR 0012 R4-3, stage A's zone contract, core 03fd96b): a sampler's zones from its SOUNDs, in the legacy engine's
 * order, as the core's slot wants them: [{sample: {$file}, rootKey, minKey, maxKey,
 * openEnded}], keys clamped 0-127 (as v1), sorted by minKey, non-overlapping, at most 128. Left out and reported by
 * track name: a sound with no file or one the clone pass could not copy; minNote > maxNote; gainDb, pan, startTime or
 * length other than 0 (the core's zone has no such field; mgmt Q1: no carry with a note); a range overlapping an
 * earlier one after the (stable) sort (the first is kept); past the cap. Never a path in the plan: only file ids (D-452).
 * The zones ride inline in the track.insert sampler slot, never a sampler.setZones intent: so stage B's round-2 rule
 * (a setZones that loses every zone on a slot holding zones becomes slot.remove, droppedSlots) never applies to them;
 * a slot whose every file fails is carried empty (D21) and stage B lists the files in zonesNotCarried.
 */
function samplerZones(p: EditJsonPlugin, owner: string, inp: PlanInputs, rep: Report, files: Record<string, string>): unknown[] {
  const out: Array<{ sample: { $file: string }; rootKey: number; minKey: number; maxKey: number; openEnded: boolean; name: string }> = [];
  const why = (name: string, reason: string): void => rep.not('sampler sounds not carried', 1, `${owner}: ${name}: ${reason}`);
  for (const snd of samplerSounds(p)) {
    const src = typeof snd.source === 'string' ? snd.source : '';
    const name = (typeof snd.name === 'string' && snd.name) || src.split(/[\\/]/).pop() || 'sound';
    if (src === '') {
      why(name, 'no file');
      continue;
    }
    if (!isSoundFilePath(src)) {
      why(name, 'its source is not a file path');
      continue;
    }
    const c = inp.clones.get(`zone:${src}`);
    if (!c || c.status !== 'cloned' || !c.fileId || !c.rel) {
      why(name, c?.status === 'dataless' ? 'not downloaded (iCloud): open it in Finder first' : c?.status ?? 'not copied');
      continue;
    }
    const nonZero = ['gainDb', 'pan', 'startTime', 'length'].filter((k) => {
      const v = snd[k];
      if (v === undefined || v === '') return false;
      const n = typeof v === 'string' && /^[-+]?(\d+(\.\d*)?|\.\d+)$/.test(v.trim()) ? Number(v) : NaN;
      return !(n === 0);
    });
    if (nonZero.length > 0) {
      why(name, `${nonZero.join(', ')} not 0 (the new engine's zone has no such setting yet)`);
      continue;
    }
    const minKey = noteOf(snd.minNote, 0);
    const maxKey = noteOf(snd.maxNote, 127);
    if (minKey > maxKey) {
      why(name, `minNote ${minKey} is above maxNote ${maxKey} (silent in v1; never swapped)`);
      continue;
    }
    files[c.fileId] = c.rel;
    out.push({ sample: { $file: c.fileId }, rootKey: noteOf(snd.keyNote, 60), minKey, maxKey, openEnded: snd.openEnded === '1' || snd.openEnded === 'true', name });
  }
  out.sort((a, b) => a.minKey - b.minKey);
  const zones: unknown[] = [];
  let prevMax = -1;
  for (const z of out) {
    if (z.minKey <= prevMax) {
      why(z.name, `keys ${z.minKey}-${z.maxKey} overlap an earlier sound`);
      continue;
    }
    if (zones.length >= ZONES_PER_SAMPLER) {
      why(z.name, `past the ${ZONES_PER_SAMPLER} sounds a sampler holds`);
      continue;
    }
    prevMax = z.maxKey;
    zones.push({ sample: z.sample, rootKey: z.rootKey, minKey: z.minKey, maxKey: z.maxKey, openEnded: z.openEnded });
  }
  return zones;
}

/** The track's FX blob entries (v1's TrackExternalFxBlob, read verbatim; scene or project scope). */
function trackFxBlobEntries(inp: PlanInputs, trackId: string): Array<{ pluginId: string; identifier: string; name: string; enabled: boolean; rawState: string; index: number }> {
  const out: Array<{ pluginId: string; identifier: string; name: string; enabled: boolean; rawState: string; index: number }> = [];
  for (const r of inp.store.select<{ value: string }>(
    `SELECT value FROM plugin_data WHERE project_id = ? AND plugin_id = 'sas.track-fx' AND lower(key) = lower(?) ORDER BY id`,
    inp.projectId,
    `track:${trackId}:externalFx`
  )) {
    const v = parseJson(r.value) as { fx?: unknown } | null;
    if (!v || !Array.isArray(v.fx)) continue;
    for (const e of v.fx as Array<Record<string, unknown>>) {
      if (!e || typeof e !== 'object') continue;
      out.push({
        pluginId: typeof e.pluginId === 'string' ? e.pluginId : '',
        identifier: typeof e.identifier === 'string' ? e.identifier : '',
        name: String(e.name ?? e.pluginId ?? 'FX'),
        enabled: e.enabled !== false,
        rawState: typeof e.rawState === 'string' ? e.rawState : '',
        index: out.length,
      });
    }
  }
  return out;
}

/** The plan directory's bytes: plan.json, files.json, report.json (canonical JSON) and blobs/<sha>.bin. */
export function planFiles(built: BuiltPlan): Array<{ rel: string; bytes: Buffer }> {
  const out: Array<{ rel: string; bytes: Buffer }> = [
    { rel: 'plan/plan.json', bytes: Buffer.from(canonicalJson(built.plan)) },
    { rel: 'plan/files.json', bytes: Buffer.from(canonicalJson({ files: built.files })) },
    { rel: 'plan/report.json', bytes: Buffer.from(canonicalJson(built.report)) },
  ];
  for (const [sha, b] of [...built.blobs.entries()].sort()) out.push({ rel: `plan/blobs/${sha}.bin`, bytes: b });
  return out;
}
