/**
 * S-485 (L5 slice S3, doc 12 §2.3): the engine core's document as the app reads it, and the one parser that turns a
 * `project.snapshot` reply into it.
 *
 * Wire facts (the core document-intent handler):
 *   - `project.snapshot` (`crates/core/src/control.rs` `project_snapshot`) answers
 *     `{seq, committed: {generation, lastSeq}, mode, readOnly, undo: {depth, redoDepth}, session, stale, schedule,
 *     project}`; `project` is `project.json`'s object (`crates/model/src/types.rs` `project_value`), every field
 *     written.
 *   - `session` (`crates/model/src/session.rs` `snapshot_value`):
 *     `{decks: {"loop-a": {activeSceneId, muted}, "loop-b": {...}}, transport: {loopRange: {startSec, endSec} | null}}`.
 *   - a scene (`scene_value`): `{id, name, lengthBars, meter: {num, den}, levelDb, muted, buses, tracks, meta, chords:
 *     {locked, seed, segments: [{start, end, root, quality}]}, key: {tonic, mode} | null, kind: {type: "scene"} |
 *     {type: "transition", from, to}, data}` (C-8a/C-8b, ADR 0006 D23–D27).
 *   - a track (`track_value`): `{id, name, role, kind: "midi", busId, levelDb, pan, muted, soloed, clipId, chain,
 *     audioClips, meta, data}`; a slot (`slot_value`) is `{type, id, enabled, ...its kind's fields}`.
 *   - `project.clips {clipIds?}` (`project_clips`) answers `{clips: [{id, notes: [{start, dur, pitch, vel}]}]}`.
 *   - ticks: 48,000 per quarter note (`TICKS_PER_QUARTER`); a chord slot is one meter denominator beat
 *     (`app_data.rs` `slot_ticks` = 4 × 48,000 / den).
 *
 * Tolerance:
 *   - A core built before C-8a sends no `meta`, `chords`, `key`, `kind` or `data`. Those read as their empty values
 *     (no chords, no key, a plain scene), so the features that need them stay hidden rather than the open failing.
 *   - A newer core's VALUES degrade instead of failing the open (red team S6): an unknown scene kind reads as a plain
 *     scene with `unknownKind` set, an unknown deck id is kept as it is, a meter denominator outside {2,4,8,16} is
 *     kept. Each is named in the document's `warnings` (the store logs them once).
 *   - Structural fields (types, ids, counts) are checked; a reply the app cannot read is refused with the JSON path
 *     that failed (H1: never an unchecked cast). Unknown extra fields are ignored.
 */

import type { CoreDocumentMode } from './core-project-state';

export const TICKS_PER_QUARTER = 48_000;
export const WHOLE_TICKS = 4 * TICKS_PER_QUARTER;

export type CoreDeckId = 'loop-a' | 'loop-b';

export interface CoreMeter {
  num: number;
  den: number;
}

export interface CoreChordSegment {
  start: number;
  end: number;
  root: string;
  quality: string;
}

export interface CoreChords {
  locked: boolean;
  seed: number | null;
  segments: CoreChordSegment[];
}

export interface CoreKey {
  tonic: string;
  mode: string;
}

/** `unknownKind`: a kind this app does not know (a newer core), shown as a plain scene. */
export type CoreSceneKind =
  | { type: 'scene'; unknownKind?: string }
  | { type: 'transition'; from: string | null; to: string | null };

/** A chain slot: its common fields typed, the kind's own fields kept as sent. */
export interface CoreSlot {
  /** `external`, `sampler`, `ducker`, `motion`, or `builtin`: an effect of an old project (an older engine's word is read as this). */
  type: string;
  id: string;
  enabled: boolean;
  fields: Record<string, unknown>;
}

export interface CoreAudioClip {
  id: string;
  source: string;
  rate: number;
  startFrames: number;
  offsetFrames: number;
  lengthFrames: number;
  gainDb: number;
  /**
   * S-637 (ADR 0006 D23, amendment 2026-11-04): the clip's app-only values (`app.cuePoints`, `app.description`);
   * absent when empty (and in documents built before S-637: tests, fixtures).
   */
  meta?: Record<string, unknown>;
  /**
   * S-866 (ADR 0010 S-866 amendment 8.1): a clip attached from the recording store names its take and chunk; absent on
   * every other clip (copies drop it). Read only: the core alone writes it.
   */
  provenance?: { sid: string; chunkIndex: number };
}

export interface CoreTrack {
  id: string;
  name: string;
  role: string | null;
  busId: string | null;
  levelDb: number;
  pan: number;
  muted: boolean;
  soloed: boolean;
  clipId: string;
  chain: CoreSlot[];
  audioClips: CoreAudioClip[];
  meta: Record<string, unknown>;
  data: Record<string, unknown>;
  /**
   * S-592 (ADR 0006 amendment VA1/VA2): the fader's volume lane, in time order (seconds, dB); absent from the snapshot
   * when empty (read as `[]`). Optional so documents built before S-592 (tests, fixtures) read as no lane.
   */
  volumeAutomation?: Array<{ time: number; db: number }>;
  /**
   * S-674 part A (core l2-package cfab5d65): the track's alternative group, the contract's flat pair (both or neither,
   * absent when none; core-alt-groups.ts reads it). Tracks of one scene sharing `altGroupId` are alternatives, those
   * sharing an `altOrder` one unit.
   */
  altGroupId?: string;
  altOrder?: number;
}

export interface CoreBus {
  id: string;
  generatorType: string;
  levelDb: number;
  muted: boolean;
  soloed: boolean;
  chain: CoreSlot[];
}

export interface CoreScene {
  id: string;
  name: string;
  lengthBars: number;
  meter: CoreMeter;
  levelDb: number;
  muted: boolean;
  buses: CoreBus[];
  tracks: CoreTrack[];
  meta: Record<string, unknown>;
  chords: CoreChords;
  key: CoreKey | null;
  kind: CoreSceneKind;
  data: Record<string, unknown>;
}

export interface CoreDeck {
  /** `loop-a` / `loop-b`; a deck id a newer core adds is kept as sent. */
  id: string;
  vcaDb: number;
  scenes: CoreScene[];
}

export interface CoreProjectModel {
  id: string;
  name: string;
  tempo: number;
  meter: CoreMeter;
  decks: CoreDeck[];
  meta: Record<string, unknown>;
  data: Record<string, unknown>;
}

export interface CoreDeckSession {
  activeSceneId: string | null;
  muted: boolean;
}

export interface CoreSession {
  decks: Record<CoreDeckId, CoreDeckSession>;
  loopRange: { startSec: number; endSec: number } | null;
}

/** The document the store holds: the snapshot's head and its project. */
export interface CoreDocument {
  seq: number;
  committed: { generation: number; lastSeq: number };
  mode: CoreDocumentMode;
  /** The core's read-only reason, or null when writable. */
  readOnly: string | null;
  /**
   * S-602 (S-599 D33(e)): `stackSeq` is the seq of the latest stack line (a `Do`, an undo or a redo), a derived write's
   * `derivedBasis`; absent from a core before S-599 (the app then sends no derived write).
   */
  undo: { depth: number; redoDepth: number; stackSeq?: number };
  session: CoreSession;
  stale: boolean;
  project: CoreProjectModel;
  /** When the app read this snapshot (epoch ms). */
  fetchedAt: number;
  /** Values this app read as a fallback (S6): unknown kinds, deck ids, meters. */
  warnings: string[];
  /**
   * S-504 (D31 B2, doc 12 §8.4): the open this snapshot's seq belongs to (16 hex characters, a string), or null when
   * the core sent none (a core before track B). Equal seq means equal document only within one open.
   */
  openEpoch: string | null;
  /**
   * S-516 (KI-7; core `parity-1` acc3950): the document's arrangements as `project.snapshot` lists them, by id; null
   * when the core lists none at all (a core before acc3950: the field is absent). Optional so documents built before
   * S-516 (tests, fixtures) read as "not listed".
   */
  arrangements?: CoreArrangementListing[] | null;
}

/** One arrangement of a core project (`project.snapshot.arrangements[]`). */
export interface CoreArrangementListing {
  id: string;
  name: string;
  /** Its log's head (the next `applyOps`' `baseSeq`). */
  headSeq: number;
  /** Why it is read-only (null: writable). */
  readOnly: string | null;
  /** The project line that added it (0: it came with the opened package). */
  addedSeq: number;
}

/** `project.snapshot.arrangements` (absent: null). Never throws past the parser's ShapeError. */
function arrangements(v: unknown): CoreArrangementListing[] | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) throw new ShapeError('/arrangements', 'expected an array');
  return v.map((a, i) => {
    const p = `/arrangements/${i}`;
    const o = obj(a, p);
    if (typeof o.id !== 'string' || o.id === '') throw new ShapeError(`${p}/id`, 'expected a string');
    const ro = o.readOnly;
    const readOnly = ro === null || ro === undefined || ro === false ? null : typeof ro === 'string' ? ro : 'read-only';
    return {
      id: o.id,
      name: typeof o.name === 'string' ? o.name : '',
      headSeq: typeof o.headSeq === 'number' && Number.isInteger(o.headSeq) && o.headSeq >= 0 ? o.headSeq : 0,
      readOnly,
      addedSeq: typeof o.addedSeq === 'number' && Number.isInteger(o.addedSeq) && o.addedSeq >= 0 ? o.addedSeq : 0,
    };
  });
}

export interface CoreNote {
  start: number;
  dur: number;
  pitch: number;
  vel: number;
}

export interface CoreClip {
  id: string;
  notes: CoreNote[];
}

export type CoreParse<T> = { ok: true; value: T } | { ok: false; path: string; why: string };

const MODES: readonly CoreDocumentMode[] = ['readWrite', 'recovery', 'reader', 'readOnly'];
const DECK_IDS: readonly CoreDeckId[] = ['loop-a', 'loop-b'];

class ShapeError extends Error {
  constructor(
    readonly path: string,
    readonly why: string
  ) {
    super(`${path}: ${why}`);
  }
}

/** The warnings of the parse in progress (parseCoreSnapshot is synchronous). */
let parseWarnings: string[] = [];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function obj(v: unknown, path: string): Record<string, unknown> {
  if (!isRecord(v)) throw new ShapeError(path, 'expected an object');
  return v;
}

function arr(v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) throw new ShapeError(path, 'expected an array');
  return v;
}

function str(o: Record<string, unknown>, k: string, path: string): string {
  const v = o[k];
  if (typeof v !== 'string') throw new ShapeError(`${path}/${k}`, 'expected a string');
  return v;
}

function id(o: Record<string, unknown>, k: string, path: string): string {
  const v = str(o, k, path);
  if (v.length === 0) throw new ShapeError(`${path}/${k}`, 'expected a non-empty id');
  return v;
}

function num(o: Record<string, unknown>, k: string, path: string): number {
  const v = o[k];
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new ShapeError(`${path}/${k}`, 'expected a finite number');
  return v;
}

function count(o: Record<string, unknown>, k: string, path: string): number {
  const v = num(o, k, path);
  if (!Number.isInteger(v) || v < 0) throw new ShapeError(`${path}/${k}`, 'expected a non-negative integer');
  return v;
}

function bool(o: Record<string, unknown>, k: string, path: string): boolean {
  const v = o[k];
  if (typeof v !== 'boolean') throw new ShapeError(`${path}/${k}`, 'expected a boolean');
  return v;
}

function optStr(o: Record<string, unknown>, k: string, path: string): string | null {
  const v = o[k];
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw new ShapeError(`${path}/${k}`, 'expected a string or null');
  return v;
}

/** `meta` / `data`: an object, or absent on a core built before C-8a. */
function optMap(o: Record<string, unknown>, k: string, path: string): Record<string, unknown> {
  const v = o[k];
  if (v === undefined || v === null) return {};
  return { ...obj(v, `${path}/${k}`) };
}

function meter(v: unknown, path: string): CoreMeter {
  const o = obj(v, path);
  const n = count(o, 'num', path);
  const d = count(o, 'den', path);
  if (n < 1 || d < 1) throw new ShapeError(path, `not a meter: ${n}/${d}`);
  if (![2, 4, 8, 16].includes(d) || n > 32) parseWarnings.push(`${path}: meter ${n}/${d} is outside the app's range; kept as sent`);
  return { num: n, den: d };
}

function slot(v: unknown, path: string): CoreSlot {
  const o = obj(v, path);
  const fields: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(o)) if (k !== 'type' && k !== 'id' && k !== 'enabled') fields[k] = val;
  const type = str(o, 'type', path);
  return { type: type === 'tracktion' ? 'builtin' : type, id: id(o, 'id', path), enabled: bool(o, 'enabled', path), fields };
}

function chain(o: Record<string, unknown>, path: string): CoreSlot[] {
  return arr(o.chain, `${path}/chain`).map((s, i) => slot(s, `${path}/chain/${i}`));
}

function audioClip(v: unknown, path: string): CoreAudioClip {
  const o = obj(v, path);
  const meta = optMap(o, 'meta', path);
  const prov = o.provenance === undefined || o.provenance === null ? null : obj(o.provenance, `${path}/provenance`);
  return {
    id: id(o, 'id', path),
    source: str(o, 'source', path),
    rate: count(o, 'rate', path),
    startFrames: count(o, 'startFrames', path),
    offsetFrames: count(o, 'offsetFrames', path),
    lengthFrames: count(o, 'lengthFrames', path),
    gainDb: num(o, 'gainDb', path),
    // present only when the clip carries some (an empty `{}` reads as absent)
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
    ...(prov ? { provenance: { sid: str(prov, 'sid', `${path}/provenance`), chunkIndex: count(prov, 'chunkIndex', `${path}/provenance`) } } : {}),
  };
}

function track(v: unknown, path: string): CoreTrack {
  const o = obj(v, path);
  const ac = o.audioClips;
  return {
    id: id(o, 'id', path),
    name: str(o, 'name', path),
    role: optStr(o, 'role', path),
    busId: optStr(o, 'busId', path),
    levelDb: num(o, 'levelDb', path),
    pan: num(o, 'pan', path),
    muted: bool(o, 'muted', path),
    soloed: bool(o, 'soloed', path),
    clipId: id(o, 'clipId', path),
    chain: chain(o, path),
    // formatVersion 1/2 documents carry no audioClips (ADR 0006 D11); the core writes `[]` from 3 on.
    audioClips: ac === undefined ? [] : arr(ac, `${path}/audioClips`).map((c, i) => audioClip(c, `${path}/audioClips/${i}`)),
    meta: optMap(o, 'meta', path),
    data: optMap(o, 'data', path),
    ...volumeLane(o.volumeAutomation),
    ...altGroupPair(o.altGroupId, o.altOrder),
  };
}

/** S-674: the typed alt-group pair, both or neither (a half pair, which the core never writes, reads as none). */
function altGroupPair(idv: unknown, order: unknown): { altGroupId?: string; altOrder?: number } {
  if (typeof idv !== 'string' || idv.length === 0 || typeof order !== 'number' || !Number.isInteger(order) || order < 0) return {};
  return { altGroupId: idv, altOrder: order };
}

/**
 * S-592: a track's volume lane, set only when it holds points (absent or null: none). Lenient: a point this app cannot
 * read is left out (the lane is a read for Animate's change check, never a reason to refuse the whole document).
 */
function volumeLane(v: unknown): { volumeAutomation?: Array<{ time: number; db: number }> } {
  if (!Array.isArray(v)) return {};
  const points = v.flatMap((p: unknown) =>
    isRecord(p) && typeof p.time === 'number' && Number.isFinite(p.time) && typeof p.db === 'number' && Number.isFinite(p.db) ? [{ time: p.time, db: p.db }] : []
  );
  return points.length > 0 ? { volumeAutomation: points } : {};
}

function bus(v: unknown, path: string): CoreBus {
  const o = obj(v, path);
  return {
    id: id(o, 'id', path),
    generatorType: str(o, 'generatorType', path),
    levelDb: num(o, 'levelDb', path),
    muted: bool(o, 'muted', path),
    soloed: bool(o, 'soloed', path),
    chain: chain(o, path),
  };
}

function chords(v: unknown, path: string): CoreChords {
  if (v === undefined || v === null) return { locked: false, seed: null, segments: [] };
  const o = obj(v, path);
  const seed = o.seed;
  if (seed !== null && seed !== undefined && (typeof seed !== 'number' || !Number.isInteger(seed))) {
    throw new ShapeError(`${path}/seed`, 'expected an integer or null');
  }
  const segments = arr(o.segments, `${path}/segments`).map((s, i) => {
    const p = `${path}/segments/${i}`;
    const so = obj(s, p);
    const start = count(so, 'start', p);
    const end = count(so, 'end', p);
    if (end <= start) throw new ShapeError(p, 'a segment ends after it starts');
    return { start, end, root: str(so, 'root', p), quality: str(so, 'quality', p) };
  });
  return { locked: bool(o, 'locked', path), seed: typeof seed === 'number' ? seed : null, segments };
}

function key(v: unknown, path: string): CoreKey | null {
  if (v === undefined || v === null) return null;
  const o = obj(v, path);
  return { tonic: str(o, 'tonic', path), mode: str(o, 'mode', path) };
}

function kind(v: unknown, path: string): CoreSceneKind {
  if (v === undefined || v === null) return { type: 'scene' };
  const o = obj(v, path);
  const t = str(o, 'type', path);
  if (t === 'scene') return { type: 'scene' };
  if (t === 'transition') return { type: 'transition', from: optStr(o, 'from', path), to: optStr(o, 'to', path) };
  parseWarnings.push(`${path}: unknown scene kind '${t}'; shown as a plain scene`);
  return { type: 'scene', unknownKind: t };
}

function scene(v: unknown, path: string): CoreScene {
  const o = obj(v, path);
  return {
    id: id(o, 'id', path),
    name: str(o, 'name', path),
    lengthBars: count(o, 'lengthBars', path),
    meter: meter(o.meter, `${path}/meter`),
    levelDb: num(o, 'levelDb', path),
    muted: bool(o, 'muted', path),
    buses: arr(o.buses, `${path}/buses`).map((b, i) => bus(b, `${path}/buses/${i}`)),
    tracks: arr(o.tracks, `${path}/tracks`).map((t, i) => track(t, `${path}/tracks/${i}`)),
    meta: optMap(o, 'meta', path),
    chords: chords(o.chords, `${path}/chords`),
    key: key(o.key, `${path}/key`),
    kind: kind(o.kind, `${path}/kind`),
    data: optMap(o, 'data', path),
  };
}

function project(v: unknown, path: string): CoreProjectModel {
  const o = obj(v, path);
  const decks = arr(o.decks, `${path}/decks`).map((d, i) => {
    const p = `${path}/decks/${i}`;
    const dobj = obj(d, p);
    const deckId = id(dobj, 'id', p);
    if (!(DECK_IDS as readonly string[]).includes(deckId)) parseWarnings.push(`${p}: unknown deck '${deckId}'; kept as sent`);
    return {
      id: deckId,
      vcaDb: num(dobj, 'vcaDb', p),
      scenes: arr(dobj.scenes, `${p}/scenes`).map((s, j) => scene(s, `${p}/scenes/${j}`)),
    };
  });
  return {
    id: id(o, 'id', path),
    name: str(o, 'name', path),
    tempo: num(o, 'tempo', path),
    meter: meter(o.meter, `${path}/meter`),
    decks,
    meta: optMap(o, 'meta', path),
    data: optMap(o, 'data', path),
  };
}

function session(v: unknown, path: string): CoreSession {
  const empty: CoreDeckSession = { activeSceneId: null, muted: false };
  if (v === undefined || v === null) return { decks: { 'loop-a': { ...empty }, 'loop-b': { ...empty } }, loopRange: null };
  const o = obj(v, path);
  const decksObj = o.decks === undefined ? {} : obj(o.decks, `${path}/decks`);
  const deck = (d: CoreDeckId): CoreDeckSession => {
    const raw = decksObj[d];
    if (raw === undefined || raw === null) return { ...empty };
    const p = `${path}/decks/${d}`;
    const dobj = obj(raw, p);
    return { activeSceneId: optStr(dobj, 'activeSceneId', p), muted: dobj.muted === true };
  };
  let loopRange: CoreSession['loopRange'] = null;
  const transport = o.transport === undefined || o.transport === null ? null : obj(o.transport, `${path}/transport`);
  if (transport && transport.loopRange !== null && transport.loopRange !== undefined) {
    const p = `${path}/transport/loopRange`;
    const r = obj(transport.loopRange, p);
    loopRange = { startSec: num(r, 'startSec', p), endSec: num(r, 'endSec', p) };
  }
  return { decks: { 'loop-a': deck('loop-a'), 'loop-b': deck('loop-b') }, loopRange };
}

/** Parse a `project.snapshot` result. Never throws. */
export function parseCoreSnapshot(raw: unknown, fetchedAt: number): CoreParse<CoreDocument> {
  parseWarnings = [];
  try {
    const o = obj(raw, '');
    const committed = obj(o.committed, '/committed');
    let modeRaw = o.mode;
    if (typeof modeRaw !== 'string') throw new ShapeError('/mode', 'expected readWrite | recovery | reader | readOnly');
    if (!(MODES as readonly string[]).includes(modeRaw)) {
      // Round 3 N-3: a mode a newer core adds opens read-only rather than failing the open.
      parseWarnings.push(`/mode: unknown document mode '${modeRaw}'; opened read-only`);
      modeRaw = 'readOnly';
    }
    const ro = o.readOnly;
    if (ro !== null && ro !== undefined && typeof ro !== 'string') throw new ShapeError('/readOnly', 'expected a string or null');
    const undo = o.undo === undefined || o.undo === null ? null : obj(o.undo, '/undo');
    return {
      ok: true,
      value: {
        seq: count(o, 'seq', ''),
        committed: { generation: count(committed, 'generation', '/committed'), lastSeq: count(committed, 'lastSeq', '/committed') },
        mode: modeRaw as CoreDocumentMode,
        readOnly: typeof ro === 'string' ? ro : null,
        undo: undo
          ? {
              depth: count(undo, 'depth', '/undo'),
              redoDepth: count(undo, 'redoDepth', '/undo'),
              ...(undo.stackSeq !== undefined ? { stackSeq: count(undo, 'stackSeq', '/undo') } : {}),
            }
          : { depth: 0, redoDepth: 0 },
        session: session(o.session, '/session'),
        stale: o.stale === true,
        project: project(o.project, '/project'),
        fetchedAt,
        warnings: parseWarnings,
        openEpoch: typeof o.openEpoch === 'string' && /^[0-9a-f]{16}$/i.test(o.openEpoch) ? o.openEpoch : null,
        arrangements: arrangements(o.arrangements),
      },
    };
  } catch (err) {
    if (err instanceof ShapeError) return { ok: false, path: err.path || '/', why: err.why };
    return { ok: false, path: '/', why: err instanceof Error ? err.message : String(err) };
  }
}

/** Parse a `project.clips` result. Never throws. */
export function parseCoreClips(raw: unknown): CoreParse<CoreClip[]> {
  try {
    const o = obj(raw, '');
    const clips = arr(o.clips, '/clips').map((c, i) => {
      const p = `/clips/${i}`;
      const co = obj(c, p);
      return {
        id: id(co, 'id', p),
        notes: arr(co.notes, `${p}/notes`).map((n, j) => {
          const np = `${p}/notes/${j}`;
          const no = obj(n, np);
          return { start: count(no, 'start', np), dur: count(no, 'dur', np), pitch: count(no, 'pitch', np), vel: count(no, 'vel', np) };
        }),
      };
    });
    return { ok: true, value: clips };
  } catch (err) {
    if (err instanceof ShapeError) return { ok: false, path: err.path || '/', why: err.why };
    return { ok: false, path: '/', why: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Walks
// ---------------------------------------------------------------------------------------------------------------

export interface CoreScenePlace {
  scene: CoreScene;
  deckId: string;
  /** The scene's position across both decks (loop-a first). */
  position: number;
}

export interface CoreTrackPlace {
  track: CoreTrack;
  scene: CoreScene;
  deckId: string;
  /** The track's position across the whole document (deck, scene, track order). */
  index: number;
}

/** Every scene, loop-a's first, in document order. */
export function coreScenes(p: CoreProjectModel): CoreScenePlace[] {
  const out: CoreScenePlace[] = [];
  for (const d of p.decks) for (const s of d.scenes) out.push({ scene: s, deckId: d.id, position: out.length });
  return out;
}

/** Every track, in document order. */
export function coreTracks(p: CoreProjectModel): CoreTrackPlace[] {
  const out: CoreTrackPlace[] = [];
  for (const d of p.decks) {
    for (const s of d.scenes) for (const t of s.tracks) out.push({ track: t, scene: s, deckId: d.id, index: out.length });
  }
  return out;
}

export function findCoreScene(p: CoreProjectModel, sceneId: string): CoreScenePlace | null {
  return coreScenes(p).find((s) => s.scene.id === sceneId) ?? null;
}

export function findCoreTrack(p: CoreProjectModel, trackId: string): CoreTrackPlace | null {
  return coreTracks(p).find((t) => t.track.id === trackId) ?? null;
}
