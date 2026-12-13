/**
 * Per-intent undo records (chat-to-DAW M0, S-391; design D invariant 5: "every intent records an inverse or a
 * scoped checkpoint").
 *
 * Where it runs: inside `ToolRegistry.execute()`, for the commands declared in `COMMAND_FIELDS`, around the handler
 * (`beginIntentUndo` after every gate has passed and the intent is appended, `finishIntentUndo` with the result). No
 * handler builds its own inverse. Why at the chokepoint: one place sees every door (UI, HTTP, CLI, plugins, chat), the
 * before-state is read before the handler starts, and the table is the single list of what is covered.
 *
 * What it records on the intent (`IntentLog.recordUndo`):
 * - `field_keys_json`: the concepts, the resolved scope (`ScopeRef[]`, durable DB ids) and the instance keys.
 * - `inverse_json`: `{ calls: [{ tool, params }, …] }`, tool calls that undo the intent, applied in order and built
 *   from state read BEFORE the handler ran (by the capture below, or the prior value the handler itself read before
 *   writing and reported: `previousDb`, `oldName`, `previousRole`); `{ calls: [] }` when the intent changed nothing;
 *   `{ unavailable: reason }` when none could be built (and no checkpoint was either).
 * - `checkpoint_id`: `icp_<uuid>` (a scoped checkpoint, intent-checkpoint.ts) or `history:<name>` (a whole-project
 *   checkpoint-service row, restorable with sas_history_undo).
 * Inverse params name targets the way the tools take them NOW (engine ids are valid for this engine session only); the
 * scope refs carry the durable ids a later undo re-resolves through (M2). M0 only RECORDS: nothing here undoes.
 *
 * Async-job tools record when their job reaches a terminal state (a JobManager listener). The capture never breaks a
 * tool call: any error, or a capture slower than `UNDO_CAPTURE_TIMEOUT_MS`, is recorded as `unavailable` and the call
 * goes on. Capture is OFF until boot wiring (`wireIntentUndo`) turns it on, so tests that register stand-in tools with
 * real names never reach the engine or the DB through it; field keys are recorded either way.
 */
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type Database from 'better-sqlite3';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import {
  COMMAND_FIELDS,
  intentFieldKeys,
  isDeclaredCommand,
  type DeclaredCommand,
  type IntentFieldKeys,
  type ScopeRef,
  type UndoStrategy,
} from './command-fields';
import {
  SqliteIntentCheckpointStore,
  MemoryIntentCheckpointStore,
  captureSceneRow,
  captureSceneSubtree,
  commitCheckpoint,
  projectCheckpointId,
  readTrackRows,
  rowCount,
  setIntentCheckpointStore,
  type PendingCheckpoint,
  type SnapshotRow,
} from './intent-checkpoint';
import { IntentLog, type IntentHandle } from './intent-log';
import { JobManager, type JobState } from './job-manager';
import { resolveScene, resolveTrack, type SceneCandidate, type TrackCandidate } from './entity-resolver';
import { dbToSlider, engineFaderPositionToDb } from '../../shared/utils/volume-conversion';
import { altGroupUnits, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import type { SongLyrics } from '../../shared/types/song-lyrics.types';

// ─── record shapes ──────────────────────────────────────────────────────────────────────────────────────────────────

export interface InverseStep {
  tool: string;
  params: Record<string, unknown>;
}

export type IntentInverse = { calls: InverseStep[] } | { unavailable: string };

/** What one intent records (the three reserved columns of `session_intents`). */
export interface IntentUndoRecord {
  fieldKeys: IntentFieldKeys;
  inverse?: IntentInverse;
  checkpointId?: string;
}

export type CheckpointOutcome = { pending: PendingCheckpoint } | { projectCheckpoint: string } | { unavailable: string };

type OutcomeFor<S extends UndoStrategy> = S extends 'inverse'
  ? { scope: ScopeRef[]; inverse: IntentInverse }
  : S extends 'checkpoint'
    ? { scope: ScopeRef[]; checkpoint: CheckpointOutcome }
    : { scope: ScopeRef[]; inverse: IntentInverse; checkpoint: CheckpointOutcome };

export type UndoOutcome = OutcomeFor<UndoStrategy>;

export interface CaptureContext {
  tool: string;
  params: Record<string, unknown>;
  projectId: string | null;
  intentId: string;
}

/** Runs after the handler (or the async job) with its result; the closure holds what `begin` captured. */
export type UndoFinisher<S extends UndoStrategy> = (result: OperationResult) => OutcomeFor<S> | Promise<OutcomeFor<S>>;

export interface UndoSpec<S extends UndoStrategy> {
  strategy: S;
  /** Every tool an inverse of this spec may call (the guard test checks each is registered). */
  inverseTools: readonly string[];
  /** Read the before-state (never write it) and return the finisher. */
  begin(ctx: CaptureContext): Promise<UndoFinisher<S>>;
}

// ─── small readers ──────────────────────────────────────────────────────────────────────────────────────────────────

function changesOf(result: OperationResult): Record<string, unknown> {
  const c = result.changes;
  return c !== null && typeof c === 'object' && !Array.isArray(c) ? (c as Record<string, unknown>) : {};
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function record(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function calls(...steps: InverseStep[]): IntentInverse {
  return { calls: steps };
}

function unavailable(reason: string): { unavailable: string } {
  return { unavailable: reason };
}

async function db(): Promise<Database.Database> {
  // The rows an intent's undo reads were the retired music DB (D-672): its getDatabase() threw here; this refuses the same way.
  throw new LegacyDatabaseRetiredError('intent undo: the music DB rows');
}

interface EngineReads {
  getTrackList(): Promise<{ ok: boolean; data?: Array<{ id: string; name: string; muted: boolean; solo: boolean; volume: number; pan: number }>; error?: string }>;
  getSceneList(): Promise<{ ok: boolean; data?: Array<{ id: string; name: string }>; error?: string }>;
}

async function engine(): Promise<EngineReads> {
  const { getSharedEngine } = await import('../../audio-engine/engine-client');
  return getSharedEngine();
}

async function activeSceneDbId(): Promise<string | null> {
  const { projectBindingService } = await import('../../music-engine/services/project-binding-service');
  return projectBindingService.getCurrentProject()?.activeSceneId ?? null;
}

/** Engine scene id ↔ DB scene id (engine scene names ARE the DB ids; the cached engine_item_id goes stale). */
interface SceneIdMap {
  engineToDb: Map<string, string>;
  dbToEngine: Map<string, string>;
}

async function sceneIdMap(): Promise<SceneIdMap> {
  const list = await (await engine()).getSceneList();
  const out: SceneIdMap = { engineToDb: new Map(), dbToEngine: new Map() };
  for (const s of list.ok && list.data ? list.data : []) {
    out.engineToDb.set(s.id, s.name);
    out.dbToEngine.set(s.name, s.id);
  }
  return out;
}

function trackDbIdByEngineId(d: Database.Database, projectId: string, engineId: string): string | undefined {
  const row = d.prepare('SELECT id FROM tracks WHERE engine_track_id = ? AND project_id = ?').get(engineId, projectId) as { id?: string } | undefined;
  return row?.id;
}

function sceneDbIdByAnyId(d: Database.Database, projectId: string, anyId: string): string | undefined {
  const row = d
    .prepare('SELECT id FROM loop_sections WHERE (id = ? OR engine_item_id = ?) AND project_id = ?')
    .get(anyId, anyId, projectId) as { id?: string } | undefined;
  return row?.id;
}

async function trackScope(projectId: string | null, engineId: string | undefined): Promise<ScopeRef[]> {
  if (!engineId) return [];
  let id: string | undefined;
  if (projectId) {
    try {
      id = trackDbIdByEngineId(await db(), projectId, engineId);
    } catch {
      id = undefined;
    }
  }
  return [{ kind: 'track', id: id ?? engineId, engineId }];
}

function sceneRef(dbId: string | undefined, engineId: string | undefined): ScopeRef[] {
  const id = dbId ?? engineId;
  return id ? [{ kind: 'scene', id, ...(engineId ? { engineId } : {}) }] : [];
}

function projectRef(projectId: string | null): ScopeRef[] {
  return projectId ? [{ kind: 'project', id: projectId }] : [];
}

/** True for an async job's immediate envelope (`{ changes: { jobId } }`). */
export function asyncJobIdOf(result: OperationResult): string | undefined {
  return str(changesOf(result).jobId);
}

// ─── selector → candidate rows, resolved BEFORE the handler without the engine (pure resolver over DB rows) ────────

interface TrackRowLite {
  id: string;
  engine_track_id: string | null;
  display_name: string;
  role: string | null;
}

/**
 * The DB rows a track selector may name: an exact DB id / engine id, else the EntityResolver over this project's
 * rows (resolved → one, ambiguous → its candidates, not found → none). The handler's own resolution picks the one
 * that was written; `pickTrackRow` matches it after the call.
 */
export function trackCandidates(d: Database.Database, projectId: string, selector: string): TrackRowLite[] {
  const rows = d
    .prepare('SELECT id, engine_track_id, display_name, role FROM tracks WHERE project_id = ?')
    .all(projectId) as TrackRowLite[];
  const exact = rows.filter((r: TrackRowLite) => r.id === selector || r.engine_track_id === selector);
  if (exact.length > 0) return exact;
  const candidates: TrackCandidate[] = rows.map((r: TrackRowLite) => ({ id: r.id, name: r.display_name, role: r.role }));
  const res = resolveTrack({ selector }, candidates);
  const ids = new Set<string>(
    res.status === 'resolved' && res.match ? [res.match.id] : (res.candidates ?? []).map((c) => c.candidate.id)
  );
  return rows.filter((r: TrackRowLite) => ids.has(r.id));
}

interface SceneRowLite {
  id: string;
  display_name: string | null;
  name: string;
}

/** Same idea for a scene selector (engine id via the scene list, DB id, display name, or the resolver). */
export function sceneCandidates(d: Database.Database, projectId: string, selector: string, ids: SceneIdMap): SceneRowLite[] {
  const rows = d.prepare('SELECT id, display_name, name FROM loop_sections WHERE project_id = ?').all(projectId) as SceneRowLite[];
  const viaEngine = ids.engineToDb.get(selector);
  const exact = rows.filter((r: SceneRowLite) => r.id === selector || r.id === viaEngine);
  if (exact.length > 0) return exact;
  const candidates: SceneCandidate[] = rows.map((r: SceneRowLite) => ({ id: r.id, name: r.name, displayName: r.display_name ?? undefined }));
  const res = resolveScene({ selector }, candidates);
  const pick = new Set<string>(
    res.status === 'resolved' && res.match ? [res.match.id] : (res.candidates ?? []).map((c) => c.candidate.id)
  );
  return rows.filter((r: SceneRowLite) => pick.has(r.id));
}

function firstSelector(params: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = params[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return undefined;
}

// ─── spec factories ─────────────────────────────────────────────────────────────────────────────────────────────────

/** A track-row checkpoint for a command that rewrites (or deletes) one track named by a selector param. */
function trackCheckpoint(selectorKeys: readonly string[], opts: { noChange?: (r: OperationResult) => string | undefined } = {}): UndoSpec<'checkpoint'> {
  return {
    strategy: 'checkpoint',
    inverseTools: [],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'checkpoint'>> {
      const projectId = ctx.projectId;
      const selector = firstSelector(ctx.params, selectorKeys);
      let rows: SnapshotRow[] = [];
      let reason = '';
      if (!projectId) reason = 'no project bound';
      else if (!selector) reason = `no track selector in ${selectorKeys.join('/')}`;
      else {
        const d = await db();
        const cands = trackCandidates(d, projectId, selector);
        rows = readTrackRows(d, projectId, cands.map((c: TrackRowLite) => c.id));
        if (rows.length === 0) reason = `track '${selector}' did not resolve before the call`;
      }
      return (result: OperationResult): OutcomeFor<'checkpoint'> => {
        const none = opts.noChange?.(result);
        if (none) return { scope: [], checkpoint: unavailable(none) };
        if (!projectId || rows.length === 0) return { scope: [], checkpoint: unavailable(reason) };
        const c = changesOf(result);
        const written = str(c.trackId) ?? str(c.trackGuid) ?? str(c.guid);
        const picked = written
          ? rows.filter((r: SnapshotRow) => r.engine_track_id === written || r.id === written)
          : rows.length === 1
            ? rows
            : [];
        if (picked.length !== 1) return { scope: [], checkpoint: unavailable('the written track is not among the captured candidates') };
        const row = picked[0];
        const dbId = String(row.id);
        const engineId = str(row.engine_track_id);
        const pending: PendingCheckpoint = { projectId, scope: { kind: 'track', id: dbId, ...(engineId ? { engineId } : {}) }, groups: [{ table: 'tracks', rows: [row] }] };
        return { scope: [pending.scope], checkpoint: { pending } };
      };
    },
  };
}

type SurfaceProp = 'mute' | 'solo' | 'volume' | 'pan';

/** An inverse for a track surface control: one engine track-list read before the call, the written track after. */
function trackSurfaceInverse(tool: 'dsl_track_mute' | 'dsl_track_solo' | 'dsl_track_volume' | 'dsl_track_pan', prop: SurfaceProp): UndoSpec<'inverse'> {
  return {
    strategy: 'inverse',
    inverseTools: [tool],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      const list = await (await engine()).getTrackList();
      const before = new Map((list.ok && list.data ? list.data : []).map((t) => [t.id, t]));
      return async (result: OperationResult): Promise<OutcomeFor<'inverse'>> => {
        const engineId = str(changesOf(result).trackId);
        const scope = await trackScope(ctx.projectId, engineId);
        const t = engineId ? before.get(engineId) : undefined;
        if (!engineId || !t) return { scope, inverse: unavailable('the track was not in the engine track list read before the call') };
        const params: Record<string, unknown> = { trackId: engineId };
        if (prop === 'mute') params.mute = t.muted;
        else if (prop === 'solo') params.solo = t.solo;
        else if (prop === 'pan') params.pan = t.pan;
        // The engine reports the legacy engine's fader position; the tool takes the UI slider (S-254: compare in dB).
        else params.volume = dbToSlider(engineFaderPositionToDb(t.volume));
        return { scope, inverse: calls({ tool, params }) };
      };
    },
  };
}

/** An inverse that deletes the scene a creating command made (scene_delete takes the engine scene id). */
function deletesCreatedScene(read: (c: Record<string, unknown>) => { engineId?: string; dbId?: string }, noChange?: (r: OperationResult) => boolean): UndoSpec<'inverse'> {
  return {
    strategy: 'inverse',
    inverseTools: ['scene_delete'],
    async begin(): Promise<UndoFinisher<'inverse'>> {
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        if (noChange?.(result)) return { scope: [], inverse: calls() };
        const ids = read(changesOf(result));
        const scope = sceneRef(ids.dbId, ids.engineId);
        if (!ids.engineId) return { scope, inverse: unavailable('the created scene has no engine id in the result') };
        return { scope, inverse: calls({ tool: 'scene_delete', params: { sceneId: ids.engineId } }) };
      };
    },
  };
}

/** An inverse that deletes the track a creating command made. */
function deletesCreatedTrack(): UndoSpec<'inverse'> {
  return {
    strategy: 'inverse',
    inverseTools: ['dsl_track_delete'],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      return async (result: OperationResult): Promise<OutcomeFor<'inverse'>> => {
        const engineId = str(changesOf(result).trackId);
        const scope = await trackScope(ctx.projectId, engineId);
        if (!engineId) return { scope, inverse: unavailable('the created track has no id in the result') };
        return { scope, inverse: calls({ tool: 'dsl_track_delete', params: { trackId: engineId } }) };
      };
    },
  };
}

function deckOf(value: unknown, fallback: string): string {
  return value === 'loop-a' || value === 'loop-b' ? value : fallback;
}

/** Start ↔ stop of one deck. */
function deckToggle(inverseTool: 'deck_play' | 'deck_stop' | 'dsl_play' | 'dsl_stop', fixedDeck?: 'loop-a' | 'loop-b'): UndoSpec<'inverse'> {
  return {
    strategy: 'inverse',
    inverseTools: [inverseTool],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        const deckId = fixedDeck ?? deckOf(changesOf(result).deckId, deckOf(ctx.params.deckId, ''));
        const scope: ScopeRef[] = deckId ? [{ kind: 'deck', id: deckId }] : [];
        if (!deckId) return { scope, inverse: unavailable('no deck id') };
        const params: Record<string, unknown> = inverseTool === 'dsl_play' || inverseTool === 'dsl_stop' ? {} : { deckId };
        return { scope, inverse: calls({ tool: inverseTool, params }) };
      };
    },
  };
}

/** The bound project's one arrangement (S-105), read before an arrangement transport call. */
async function projectArrangementId(projectId: string | null): Promise<string | undefined> {
  if (!projectId) return undefined;
  const { projectArrangementIdOf } = await import('./arranger/arrangement-store');
  return projectArrangementIdOf(await db(), projectId) ?? undefined;
}

/**
 * S-419: the arrangement's start ↔ stop. Scope = the project's arrangement (the reply's id, else the one read
 * before). A Play that found it already playing changed nothing. The handoff between the arrangement and the decks
 * stays the engine's (D-039): undoing a Play stops the arrangement, it does not restart a deck.
 */
function arrangementTransport(inverseTool: 'arrangement_play' | 'arrangement_stop'): UndoSpec<'inverse'> {
  return {
    strategy: 'inverse',
    inverseTools: [inverseTool],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      const before = await projectArrangementId(ctx.projectId);
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        const changes = changesOf(result);
        const arrangementId = str(changes.arrangementId) ?? before;
        const scope: ScopeRef[] = arrangementId ? [{ kind: 'arrangement', id: arrangementId }] : [];
        if (changes.alreadyPlaying === true) return { scope, inverse: calls() };
        return { scope, inverse: calls({ tool: inverseTool, params: {} }) };
      };
    },
  };
}

/** The scene that was active before the call, as the engine id scene_activate takes. */
async function capturePreviousActiveScene(): Promise<{ dbId: string | null; engineId: string | undefined; ids: SceneIdMap }> {
  const dbId = await activeSceneDbId();
  const ids = await sceneIdMap();
  return { dbId, engineId: dbId ? ids.dbToEngine.get(dbId) : undefined, ids };
}

/** bars / meter: the prior value (inverse) AND the scene row + chord progression (checkpoint; the edit may clear it). */
function sceneRowEdit(tool: 'scene_set_bars' | 'scene_set_time_signature'): UndoSpec<'inverse+checkpoint'> {
  return {
    strategy: 'inverse+checkpoint',
    inverseTools: [tool],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse+checkpoint'>> {
      const projectId = ctx.projectId;
      const selector = firstSelector(ctx.params, ['sceneId']);
      const ids = await sceneIdMap();
      const captured = new Map<string, PendingCheckpoint>();
      if (projectId && selector) {
        const d = await db();
        for (const s of sceneCandidates(d, projectId, selector, ids)) captured.set(s.id, captureSceneRow(d, projectId, s.id, ids.dbToEngine.get(s.id)));
      }
      return (result: OperationResult): OutcomeFor<'inverse+checkpoint'> => {
        const engineId = str(changesOf(result).sceneId);
        const dbId = engineId ? ids.engineToDb.get(engineId) ?? (captured.has(engineId) ? engineId : undefined) : captured.size === 1 ? [...captured.keys()][0] : undefined;
        const pending = dbId ? captured.get(dbId) : undefined;
        const scope = sceneRef(dbId, engineId);
        if (!pending || !projectId) {
          const why = 'the written scene is not among the captured candidates';
          return { scope, inverse: unavailable(why), checkpoint: unavailable(why) };
        }
        const sceneRow = pending.groups.find((g) => g.table === 'loop_sections')?.rows[0] ?? {};
        const inverse: IntentInverse =
          tool === 'scene_set_bars'
            ? num(sceneRow.length_bars) !== undefined
              ? calls({ tool, params: { sceneId: engineId ?? dbId, barLength: sceneRow.length_bars } })
              : unavailable('no prior length_bars')
            : str(sceneRow.time_signature)
              ? calls({ tool, params: { sceneId: engineId ?? dbId, timeSignature: sceneRow.time_signature } })
              : unavailable('no prior time_signature');
        return { scope, inverse, checkpoint: { pending } };
      };
    },
  };
}

// ─── S-406: the song's lyric document and its take pins (DB only, never the engine) ───────────────────────────────

interface LyricsBefore {
  arrangementId: string | null;
  doc: SongLyrics | null;
}

async function readLyricsBefore(projectId: string | null): Promise<LyricsBefore> {
  if (!projectId) return { arrangementId: null, doc: null };
  const d = await db();
  const { projectArrangementIdOf } = await import('./arranger/arrangement-store');
  const { readSongLyrics } = await import('./arranger/song-lyrics-store');
  const arrangementId = projectArrangementIdOf(d, projectId);
  return { arrangementId, doc: arrangementId ? readSongLyrics(d, projectId, arrangementId) : null };
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * The `lyrics_set_section` calls that put the listed sections back as they were in `before` (a section the write
 * created goes back to empty). Sections that did not repeat another come first, so a repeat's restored `sameAs`
 * mirrors restored words; `vary: true` keeps the chorus rule out of the undo.
 */
export function lyricsRestoreCalls(before: SongLyrics | null, after: SongLyrics | null, instanceIds: readonly string[]): InverseStep[] {
  const sources: InverseStep[] = [];
  const repeats: InverseStep[] = [];
  for (const id of instanceIds) {
    const a = after?.sections[id];
    if (!a) continue;
    const b = before?.sections[id];
    const patch: Record<string, unknown> = {};
    const prevSameAs = b?.sameAs ?? null;
    if (prevSameAs !== (a.sameAs ?? null)) patch.sameAs = prevSameAs;
    if (!prevSameAs && !sameJson(b?.lines ?? [], a.lines)) patch.lines = [...(b?.lines ?? [])];
    if (!sameJson(b?.locks ?? [], a.locks)) patch.locks = [...(b?.locks ?? [])];
    if (!sameJson(b?.hints ?? [], a.hints)) patch.hints = (b?.hints ?? []).map((h) => ({ ...h }));
    if ((b?.role ?? null) !== (a.role ?? null)) patch.role = b?.role ?? null;
    if ((b?.take ?? null) !== (a.take ?? null)) patch.take = b?.take ?? null;
    if ((b?.renderedSig ?? null) !== (a.renderedSig ?? null)) patch.renderedSig = b?.renderedSig ?? null;
    if ((b?.voiceTrackDbId ?? null) !== (a.voiceTrackDbId ?? null)) patch.voiceTrackDbId = b?.voiceTrackDbId ?? null;
    if (Object.keys(patch).length === 0) continue;
    (prevSameAs ? repeats : sources).push({ tool: 'lyrics_set_section', params: { instanceId: id, patch, vary: true } });
  }
  return [...sources, ...repeats];
}

function lyricsScope(arrangementId: string | undefined, instanceIds: readonly string[]): ScopeRef[] {
  return [...(arrangementId ? [{ kind: 'arrangement' as const, id: arrangementId }] : []), ...instanceIds.map((id: string) => ({ kind: 'section' as const, id }))];
}

function stringList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x: unknown): x is string => typeof x === 'string') : [];
}

const lyricsSectionUndo: UndoSpec<'inverse'> = {
  strategy: 'inverse',
  inverseTools: ['lyrics_set_section'],
  async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
    const before = await readLyricsBefore(ctx.projectId);
    return async (result: OperationResult): Promise<OutcomeFor<'inverse'>> => {
      const c = changesOf(result);
      const ids = stringList(c.instanceIds);
      const arrangementId = str(c.arrangementId);
      const scope = lyricsScope(arrangementId, ids);
      if (!arrangementId || before.arrangementId !== arrangementId) return { scope, inverse: unavailable('the arrangement read before the call is not the one written') };
      const after = await readLyricsBefore(ctx.projectId);
      return { scope, inverse: calls(...lyricsRestoreCalls(before.doc, after.doc, ids)) };
    };
  },
};

const lyricsDescriptionUndo: UndoSpec<'inverse'> = {
  strategy: 'inverse',
  inverseTools: ['lyrics_set_description'],
  async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
    const before = await readLyricsBefore(ctx.projectId);
    return (result: OperationResult): OutcomeFor<'inverse'> => {
      const arrangementId = str(changesOf(result).arrangementId);
      const scope = lyricsScope(arrangementId, []);
      if (!arrangementId || before.arrangementId !== arrangementId) return { scope, inverse: unavailable('the arrangement read before the call is not the one written') };
      return { scope, inverse: calls({ tool: 'lyrics_set_description', params: { description: before.doc?.description ?? '' } }) };
    };
  },
};

interface PicksState {
  arrangementId: string | null;
  /** instanceId → (groupId → unit order). */
  picks: Map<string, Record<string, number>>;
  catalog: SceneCatalog | null;
}

async function readPicks(projectId: string | null): Promise<PicksState> {
  if (!projectId) return { arrangementId: null, picks: new Map(), catalog: null };
  const d = await db();
  const { projectArrangementIdOf, loadArrangement } = await import('./arranger/arrangement-store');
  const { buildSceneCatalog } = await import('./arranger/arrangement-catalog');
  const arrangementId = projectArrangementIdOf(d, projectId);
  const doc = arrangementId ? loadArrangement(d, projectId, arrangementId) : null;
  const picks = new Map<string, Record<string, number>>();
  for (const inst of Object.values(doc?.instances ?? {})) picks.set(String(inst.id), { ...(inst.altPicks ?? {}) });
  return { arrangementId, picks, catalog: doc ? buildSceneCatalog(d, projectId) : null };
}

/**
 * The `arrangement_assign_takes` calls that put every changed take pick back (`take` 1-based in its group, or
 * 'auto' for no pick), built from the picks and the takes groups read BEFORE the call.
 */
export function takePickRestoreCalls(
  before: ReadonlyMap<string, Readonly<Record<string, number>>>,
  after: ReadonlyMap<string, Readonly<Record<string, number>>>,
  catalog: Pick<SceneCatalog, 'tracks'>
): { steps: InverseStep[]; instanceIds: string[] } | { unavailable: string } {
  const steps: InverseStep[] = [];
  const instanceIds: string[] = [];
  const units = altGroupUnits(catalog);
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(id) ?? {};
    const a = after.get(id) ?? {};
    for (const groupId of new Set([...Object.keys(b), ...Object.keys(a)])) {
      if (b[groupId] === a[groupId]) continue;
      const member = catalog.tracks.find((t) => t.altGroupId === groupId);
      if (!member) return { unavailable: `no layer of takes group ${groupId} to name in the inverse` };
      const prev = b[groupId];
      let take: number | 'auto' = 'auto';
      if (prev !== undefined) {
        const k = (units.get(groupId) ?? []).indexOf(prev);
        if (k < 0) return { unavailable: `the earlier pick of group ${groupId} named no take` };
        take = k + 1;
      }
      steps.push({ tool: 'arrangement_assign_takes', params: { instanceId: id, track: String(member.id), take } });
      if (!instanceIds.includes(id)) instanceIds.push(id);
    }
  }
  return { steps, instanceIds };
}

const takePickUndo: UndoSpec<'inverse'> = {
  strategy: 'inverse',
  inverseTools: ['arrangement_assign_takes'],
  async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
    const before = await readPicks(ctx.projectId);
    return async (result: OperationResult): Promise<OutcomeFor<'inverse'>> => {
      const arrangementId = str(changesOf(result).arrangementId);
      if (!arrangementId || before.arrangementId !== arrangementId || !before.catalog) {
        return { scope: lyricsScope(arrangementId, []), inverse: unavailable('the arrangement read before the call is not the one written') };
      }
      const after = await readPicks(ctx.projectId);
      const built = takePickRestoreCalls(before.picks, after.picks, before.catalog);
      if ('unavailable' in built) return { scope: lyricsScope(arrangementId, []), inverse: unavailable(built.unavailable) };
      return { scope: lyricsScope(arrangementId, built.instanceIds), inverse: calls(...built.steps) };
    };
  },
};

// ─── the builders: one per declared command, typed against the table's declared strategy ───────────────────────────

type UndoSpecs = { readonly [C in DeclaredCommand]: UndoSpec<(typeof COMMAND_FIELDS)[C]['undo']> };

const isPlanOnly = (r: OperationResult): boolean => changesOf(r).mode === 'plan_only';

export const UNDO_SPECS: UndoSpecs = {
  dsl_track_create: deletesCreatedTrack(),
  add_instrument: deletesCreatedTrack(),
  scene_create: deletesCreatedScene((c) => ({ engineId: str(c.sceneId), dbId: str(c.dbSceneId) })),
  compose_scene: deletesCreatedScene((c) => ({ engineId: str(c.sceneId), dbId: str(c.dbSceneId) })),
  scene_duplicate: deletesCreatedScene((c) => ({ engineId: str(c.newSceneId), dbId: str(c.newSceneDbId) })),
  create_transition_scene: deletesCreatedScene((c) => ({ engineId: str(c.engineSceneId), dbId: str(c.sceneId) })),
  make_beat: deletesCreatedScene((c) => {
    const inner = record(c.__compose_scene);
    return { engineId: str(inner.sceneId), dbId: str(inner.dbSceneId) };
  }, isPlanOnly),

  scene_activate: {
    strategy: 'inverse',
    inverseTools: ['scene_activate'],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      const prev = await capturePreviousActiveScene();
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        const engineId = str(changesOf(result).activatedId);
        const scope = [...projectRef(ctx.projectId), ...sceneRef(engineId ? prev.ids.engineToDb.get(engineId) : undefined, engineId)];
        if (!prev.dbId) return { scope, inverse: unavailable('no scene was active before the call') };
        if (engineId && prev.engineId === engineId) return { scope, inverse: calls() };
        if (!prev.engineId) return { scope, inverse: unavailable('the previously active scene is not in the engine scene list') };
        return { scope, inverse: calls({ tool: 'scene_activate', params: { sceneId: prev.engineId } }) };
      };
    },
  },

  play_scene: {
    strategy: 'inverse',
    inverseTools: ['deck_stop', 'scene_activate'],
    async begin(): Promise<UndoFinisher<'inverse'>> {
      const prev = await capturePreviousActiveScene();
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        const c = changesOf(result);
        const deckId = c.deck === 'main' ? 'loop-b' : 'loop-a';
        const engineId = str(c.sceneId);
        const scope: ScopeRef[] = [...sceneRef(engineId ? prev.ids.engineToDb.get(engineId) : undefined, engineId), { kind: 'deck', id: deckId }];
        const steps: InverseStep[] = [{ tool: 'deck_stop', params: { deckId } }];
        if (prev.engineId && engineId && prev.engineId !== engineId) steps.push({ tool: 'scene_activate', params: { sceneId: prev.engineId } });
        return { scope, inverse: { calls: steps } };
      };
    },
  },

  dsl_track_mute: trackSurfaceInverse('dsl_track_mute', 'mute'),
  dsl_track_solo: trackSurfaceInverse('dsl_track_solo', 'solo'),
  dsl_track_volume: trackSurfaceInverse('dsl_track_volume', 'volume'),
  dsl_track_pan: trackSurfaceInverse('dsl_track_pan', 'pan'),

  dsl_track_rename: {
    strategy: 'inverse',
    inverseTools: ['dsl_track_rename'],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      const names = new Map<string, string>();
      if (ctx.projectId) {
        const rows = (await db())
          .prepare('SELECT engine_track_id, display_name FROM tracks WHERE project_id = ? AND engine_track_id IS NOT NULL')
          .all(ctx.projectId) as Array<{ engine_track_id: string; display_name: string }>;
        for (const r of rows) names.set(r.engine_track_id, r.display_name);
      }
      return async (result: OperationResult): Promise<OutcomeFor<'inverse'>> => {
        const engineId = str(changesOf(result).trackId);
        const scope = await trackScope(ctx.projectId, engineId);
        const before = engineId ? names.get(engineId) : undefined;
        if (!engineId || !before) return { scope, inverse: unavailable('no prior display name for the track') };
        return { scope, inverse: calls({ tool: 'dsl_track_rename', params: { trackId: engineId, name: before } }) };
      };
    },
  },

  dsl_track_set_role: {
    strategy: 'inverse',
    inverseTools: ['dsl_track_set_role'],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      return async (result: OperationResult): Promise<OutcomeFor<'inverse'>> => {
        const c = changesOf(result);
        const engineId = str(c.trackId);
        const scope = await trackScope(ctx.projectId, engineId);
        const prev = str(c.previousRole);
        if (!engineId || !prev) return { scope, inverse: unavailable('the track had no prior role to restore') };
        return { scope, inverse: calls({ tool: 'dsl_track_set_role', params: { track: engineId, role: prev } }) };
      };
    },
  },

  deck_play: deckToggle('deck_stop'),
  deck_stop: deckToggle('deck_play'),
  dsl_play: deckToggle('dsl_stop', 'loop-a'),
  dsl_stop: deckToggle('dsl_play', 'loop-a'),

  transition_add_crossfade: {
    strategy: 'inverse',
    inverseTools: ['transition_remove'],
    async begin(): Promise<UndoFinisher<'inverse'>> {
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        const c = changesOf(result);
        const groupId = str(c.groupId);
        const scope = sceneRef(str(c.transitionSceneId), undefined);
        if (!groupId) return { scope, inverse: unavailable('no crossfade group id in the result') };
        return { scope, inverse: calls({ tool: 'transition_remove', params: { target: groupId } }) };
      };
    },
  },

  fx_add_plugin: {
    strategy: 'inverse',
    inverseTools: ['fx_remove_plugin'],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      return async (result: OperationResult): Promise<OutcomeFor<'inverse'>> => {
        const c = changesOf(result);
        const engineId = str(c.trackId);
        const scope = await trackScope(ctx.projectId, engineId);
        const index = num(c.pluginIndex);
        if (!engineId || index === undefined) return { scope, inverse: unavailable('no plugin slot in the result') };
        return { scope, inverse: calls({ tool: 'fx_remove_plugin', params: { track: engineId, pluginIndex: index } }) };
      };
    },
  },

  dsl_set_tempo: {
    strategy: 'inverse',
    inverseTools: ['dsl_set_tempo'],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      let before: number | undefined;
      if (ctx.projectId) {
        const row = (await db()).prepare('SELECT tempo FROM projects WHERE id = ?').get(ctx.projectId) as { tempo?: unknown } | undefined;
        before = num(row?.tempo);
      }
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        const bpm = before ?? num(changesOf(result).old_tempo);
        const scope = projectRef(ctx.projectId);
        if (bpm === undefined) return { scope, inverse: unavailable('no prior tempo') };
        return { scope, inverse: calls({ tool: 'dsl_set_tempo', params: { bpm } }) };
      };
    },
  },

  sas_history_checkpoint: {
    strategy: 'inverse',
    inverseTools: ['sas_history_delete'],
    async begin(): Promise<UndoFinisher<'inverse'>> {
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        const name = str(record(changesOf(result).checkpoint).name);
        if (!name) return { scope: [], inverse: unavailable('no checkpoint name in the result') };
        return { scope: [{ kind: 'history', id: name }], inverse: calls({ tool: 'sas_history_delete', params: { name } }) };
      };
    },
  },

  scene_set_level: {
    strategy: 'inverse',
    inverseTools: ['scene_set_level'],
    async begin(): Promise<UndoFinisher<'inverse'>> {
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        const c = changesOf(result);
        const sceneId = str(c.sceneId); // the DB id (scene_set_level takes it as its selector)
        const prev = num(c.previousDb);
        const scope = sceneRef(sceneId, undefined);
        if (!sceneId || prev === undefined) return { scope, inverse: unavailable('no prior level in the result') };
        return { scope, inverse: calls({ tool: 'scene_set_level', params: { scene: sceneId, levelDb: prev } }) };
      };
    },
  },

  arrangement_set_scene_gain: {
    strategy: 'inverse',
    inverseTools: ['scene_set_level'],
    async begin(): Promise<UndoFinisher<'inverse'>> {
      // The level each scene played at before (the cards' read: stored level + any legacy gain; absent = 0 dB).
      const { getSceneLevelService } = await import('./scene-level-service');
      const levels = getSceneLevelService().levels();
      const ids = await sceneIdMap();
      return (result: OperationResult): OutcomeFor<'inverse'> => {
        const engineId = str(changesOf(result).scene_id);
        const dbId = engineId ? ids.engineToDb.get(engineId) : undefined;
        const scope = sceneRef(dbId, engineId);
        if (!dbId) return { scope, inverse: unavailable('the scene is not in the engine scene list read before the call') };
        // The inverse goes through the concept's OWNER (scene_set_level), not the duplicate writer.
        return { scope, inverse: calls({ tool: 'scene_set_level', params: { scene: dbId, levelDb: levels[dbId] ?? 0 } }) };
      };
    },
  },

  scene_rename: {
    strategy: 'inverse',
    inverseTools: ['scene_rename'],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'inverse'>> {
      return async (result: OperationResult): Promise<OutcomeFor<'inverse'>> => {
        const c = changesOf(result);
        const engineId = str(c.sceneId);
        const oldName = str(c.oldName);
        let dbId: string | undefined;
        if (engineId && ctx.projectId) {
          try {
            dbId = sceneDbIdByAnyId(await db(), ctx.projectId, engineId);
          } catch {
            dbId = undefined;
          }
        }
        const scope = sceneRef(dbId, engineId);
        if (!engineId || !oldName) return { scope, inverse: unavailable('no prior name in the result') };
        return { scope, inverse: calls({ tool: 'scene_rename', params: { sceneId: engineId, newName: oldName } }) };
      };
    },
  },

  scene_set_bars: sceneRowEdit('scene_set_bars'),
  scene_set_time_signature: sceneRowEdit('scene_set_time_signature'),

  scene_delete: {
    strategy: 'checkpoint',
    inverseTools: [],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'checkpoint'>> {
      const projectId = ctx.projectId;
      const selector = firstSelector(ctx.params, ['sceneId']);
      const ids = await sceneIdMap();
      const captured = new Map<string, PendingCheckpoint>();
      if (projectId && selector) {
        const d = await db();
        for (const s of sceneCandidates(d, projectId, selector, ids)) captured.set(s.id, captureSceneSubtree(d, projectId, s.id, ids.dbToEngine.get(s.id)));
      }
      return (result: OperationResult): OutcomeFor<'checkpoint'> => {
        const engineId = str(changesOf(result).sceneId);
        const dbId = engineId ? ids.engineToDb.get(engineId) : captured.size === 1 ? [...captured.keys()][0] : undefined;
        const pending = dbId ? captured.get(dbId) : undefined;
        const scope = sceneRef(dbId, engineId);
        if (!pending || rowCount(pending) === 0) return { scope, checkpoint: unavailable('the deleted scene is not among the captured candidates') };
        return { scope, checkpoint: { pending } };
      };
    },
  },

  dsl_track_delete: trackCheckpoint(['trackId']),
  midi_write_notes: trackCheckpoint(['track', 'trackId', 'trackGuid']),
  dsl_generate_midi: trackCheckpoint(['track', 'trackGuid', 'trackId']),
  revise_track: trackCheckpoint(['trackId'], { noChange: (r) => (isPlanOnly(r) ? 'plan only: nothing changed' : undefined) }),
  dsl_set_preset: trackCheckpoint(['track', 'trackId', 'trackGuid']),
  dsl_shuffle_preset: trackCheckpoint(['track', 'trackId', 'trackGuid']),
  dsl_load_fx_chain: trackCheckpoint(['track', 'trackId', 'trackGuid']),
  rack_apply_random_fx: trackCheckpoint(['trackGuid', 'trackId', 'track']),

  sas_history_undo: {
    strategy: 'checkpoint',
    inverseTools: [],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'checkpoint'>> {
      // Restoring a checkpoint replaces the whole project, so its reversal is a whole-project checkpoint taken first
      // (the existing checkpoint-service primitive; restorable with sas_history_undo by this name).
      const { createCheckpoint } = await import('./checkpoint-service');
      const name = `intent-${ctx.intentId}`;
      const made = await createCheckpoint({ name, createdBy: 'workflow', notes: 'S-391: state before sas_history_undo' });
      return (): OutcomeFor<'checkpoint'> => ({
        scope: projectRef(ctx.projectId),
        checkpoint: made.ok ? { projectCheckpoint: made.checkpoint.name } : unavailable(`checkpoint failed: ${made.error}`),
      });
    },
  },

  lyrics_set_section: lyricsSectionUndo,
  lyrics_set_description: lyricsDescriptionUndo,
  arrangement_assign_takes: takePickUndo,
  arrangement_play: arrangementTransport('arrangement_stop'),
  arrangement_stop: arrangementTransport('arrangement_play'),
  lyrics_pin_takes: takePickUndo,

  sas_apply_plan: {
    strategy: 'checkpoint',
    inverseTools: [],
    async begin(ctx: CaptureContext): Promise<UndoFinisher<'checkpoint'>> {
      // The plan executor already takes a whole-project checkpoint before applying (rollback strategy
      // 'checkpoint_undo', the default): record ITS name instead of taking a second one.
      return (result: OperationResult): OutcomeFor<'checkpoint'> => {
        const c = changesOf(result);
        const scope = projectRef(ctx.projectId);
        if (c.dryRun === true) return { scope, checkpoint: unavailable('dry run: nothing changed') };
        const name = str(record(c.apply).checkpoint);
        return { scope, checkpoint: name ? { projectCheckpoint: name } : unavailable('the plan applied without a checkpoint (skipCheckpoint)') };
      };
    },
  },
};

// ─── orchestration (called by ToolRegistry.execute) ────────────────────────────────────────────────────────────────

/** A capture slower than this is abandoned and recorded unavailable (a latency bound on the call, not taste). */
export const UNDO_CAPTURE_TIMEOUT_MS = 2000;

let captureEnabled = false;

/** Turn before-state capture on (boot) or off (tests). Field keys are recorded either way. */
export function setIntentUndoCapture(enabled: boolean): void {
  captureEnabled = enabled;
}

export function isIntentUndoCaptureEnabled(): boolean {
  return captureEnabled;
}

export interface IntentUndoHandle {
  tool: DeclaredCommand;
  intentId: string;
  projectId: string | null;
  strategy: UndoStrategy;
  finisher: UndoFinisher<UndoStrategy> | null;
  /** Why there is no finisher (capture off, failed or timed out). */
  captureNote?: string;
}

/** The concept-only field keys for an intent of `tool` (no resolved scope): what a refusal or a pending row carries. */
export function declaredFieldKeys(tool: string): IntentFieldKeys | undefined {
  return isDeclaredCommand(tool) ? intentFieldKeys(tool, []) : undefined;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`capture timed out after ${ms} ms`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
    p.then(
      (v: T) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/**
 * Before the handler: read the before-state for a declared command. Never rejects. Synchronous (no extra tick before
 * the handler, so concurrent callers keep their order) for an undeclared tool (undefined) or while capture is off.
 */
export function beginIntentUndo(ctx: CaptureContext): IntentUndoHandle | undefined | Promise<IntentUndoHandle> {
  if (!isDeclaredCommand(ctx.tool)) return undefined;
  const tool: DeclaredCommand = ctx.tool;
  const spec: UndoSpec<UndoStrategy> = UNDO_SPECS[tool];
  const base: IntentUndoHandle = { tool, intentId: ctx.intentId, projectId: ctx.projectId, strategy: spec.strategy, finisher: null };
  if (!captureEnabled) return { ...base, captureNote: 'before-state capture is off' };
  let begun: Promise<UndoFinisher<UndoStrategy>>;
  try {
    begun = spec.begin(ctx);
  } catch (err: unknown) {
    begun = Promise.reject(err);
  }
  return withTimeout(begun, UNDO_CAPTURE_TIMEOUT_MS).then(
    (finisher: UndoFinisher<UndoStrategy>): IntentUndoHandle => ({ ...base, finisher }),
    (err: unknown): IntentUndoHandle => ({ ...base, captureNote: `before-state capture failed: ${err instanceof Error ? err.message : String(err)}` })
  );
}

function toRecord(h: IntentUndoHandle, outcome: UndoOutcome): IntentUndoRecord {
  const rec: IntentUndoRecord = { fieldKeys: intentFieldKeys(h.tool, outcome.scope) };
  let checkpointNote: string | undefined;
  if ('checkpoint' in outcome) {
    const cp = outcome.checkpoint;
    if ('pending' in cp) {
      try {
        rec.checkpointId = commitCheckpoint(cp.pending, h.intentId);
      } catch (err: unknown) {
        checkpointNote = `checkpoint store failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else if ('projectCheckpoint' in cp) {
      rec.checkpointId = projectCheckpointId(cp.projectCheckpoint);
    } else {
      checkpointNote = cp.unavailable;
    }
  }
  if ('inverse' in outcome) rec.inverse = outcome.inverse;
  // A checkpoint-only command that recorded no checkpoint says why in inverse_json.
  if (!('inverse' in outcome) && rec.checkpointId === undefined) rec.inverse = unavailable(checkpointNote ?? 'no checkpoint');
  return rec;
}

function recordUnavailable(h: IntentUndoHandle, log: IntentHandle, reason: string): void {
  IntentLog.getInstance().recordUndo(log, { fieldKeys: intentFieldKeys(h.tool, []), inverse: unavailable(reason) });
}

async function finishWith(h: IntentUndoHandle, log: IntentHandle, result: OperationResult): Promise<void> {
  if (!h.finisher) {
    recordUnavailable(h, log, h.captureNote ?? 'no capture');
    return;
  }
  try {
    const outcome = await h.finisher(result);
    IntentLog.getInstance().recordUndo(log, toRecord(h, outcome));
  } catch (err: unknown) {
    recordUnavailable(h, log, `undo record failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Tests: resolves once every pending async-job record has been written. */
const pendingRecords = new Set<Promise<void>>();

export async function flushIntentUndoForTests(): Promise<void> {
  while (pendingRecords.size > 0) await Promise.all([...pendingRecords]);
}

function track(p: Promise<void>): void {
  const safe = p.catch((err: unknown): void => {
    console.warn('[IntentUndo] record failed:', err instanceof Error ? err.message : String(err));
  });
  pendingRecords.add(safe);
  void safe.finally(() => pendingRecords.delete(safe));
}

function awaitJob(jobId: string): Promise<JobState | undefined> {
  const jobs = JobManager.getInstance();
  return new Promise<JobState | undefined>((resolve) => {
    const terminal = (j: JobState | undefined): boolean => j === undefined || j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled';
    const now = jobs.getJob(jobId);
    if (terminal(now)) {
      resolve(now);
      return;
    }
    const listener = (j: JobState): void => {
      if (j.id !== jobId || !terminal(j)) return;
      jobs.removeListener(listener);
      resolve(j);
    };
    jobs.addListener(listener);
  });
}

function jobResultAsOperation(tool: string, job: JobState): OperationResult {
  const r = job.result;
  if (r !== null && typeof r === 'object' && typeof (r as Record<string, unknown>).success === 'boolean') {
    const o = r as Record<string, unknown>;
    return { success: o.success === true, action: tool, message: String(o.message ?? ''), changes: record(o.changes) };
  }
  return { success: true, action: tool, message: '', changes: record(r) };
}

/**
 * After the handler: record the intent's field keys and its inverse / checkpoint. Never throws. A failed call records
 * its field keys only. An async job's immediate envelope defers the record to the job's terminal state.
 */
export function finishIntentUndo(h: IntentUndoHandle | undefined, log: IntentHandle, result: OperationResult | null): void {
  if (!h || log.seq === null) return;
  try {
    if (result === null || !result.success) {
      IntentLog.getInstance().recordUndo(log, { fieldKeys: intentFieldKeys(h.tool, []) });
      return;
    }
    if (!h.finisher) {
      recordUnavailable(h, log, h.captureNote ?? 'no capture');
      return;
    }
    const jobId = asyncJobIdOf(result);
    if (!jobId) {
      track(finishWith(h, log, result));
      return;
    }
    track(
      awaitJob(jobId).then(async (job: JobState | undefined): Promise<void> => {
        if (!job) return recordUnavailable(h, log, `job ${jobId} is gone`);
        if (job.status !== 'completed') return recordUnavailable(h, log, `job ${job.status}${job.error ? `: ${job.error}` : ''}`);
        await finishWith(h, log, jobResultAsOperation(h.tool, job));
      })
    );
  } catch (err: unknown) {
    console.warn('[IntentUndo] record failed:', err instanceof Error ? err.message : String(err));
  }
}

/** Boot wiring: scoped checkpoints onto the DB when its table exists, and before-state capture on. */
/**
 * mgmt (D-185, S-391 review): before-state capture costs one engine read per declared mutation on the live engine
 * (reads queue behind writes, S-354), so it ships OFF. `SAS_INTENT_INVERSE=1` turns it on until the apply-gate latency
 * measurement (p50/p95, flag on vs off) decides the default. Field keys and refusals are recorded either way.
 */
export function intentInverseEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SAS_INTENT_INVERSE === '1';
}

export function wireIntentUndo(database: Database.Database, env: NodeJS.ProcessEnv = process.env): boolean {
  let durable = false;
  try {
    if (SqliteIntentCheckpointStore.tableExists(database)) {
      setIntentCheckpointStore(new SqliteIntentCheckpointStore(database));
      durable = true;
    } else {
      setIntentCheckpointStore(new MemoryIntentCheckpointStore());
      console.log('[IntentUndo] session_intent_checkpoints not present (migration 095 not applied) — scoped checkpoints in memory only');
    }
  } catch (err: unknown) {
    console.warn('[IntentUndo] checkpoint store wiring failed:', err instanceof Error ? err.message : String(err));
  }
  const capture = intentInverseEnabled(env);
  setIntentUndoCapture(capture);
  console.log(`[IntentUndo] before-state capture ${capture ? 'ON (SAS_INTENT_INVERSE=1)' : 'off (set SAS_INTENT_INVERSE=1 to record inverses)'}`);
  return durable;
}
