/**
 * S-496 (L5 slice S6, doc 12 §2.3 C-8 rows, §4; ADR 0006 D23-D25, D28): the agent tools for app-only data on a
 * project of the engine core. `CORE_TOOL_HANDLERS` (core-tool-handlers.ts) takes these; the registry runs them
 * instead of the legacy handlers when a core project is open (tool-core-classification.ts routes them).
 *
 *   - `get_musical_context` / `set_musical_context`: the focus scene's key and chords (typed `Scene.key`,
 *     `Scene.chords`), its genre (`meta` `app.genre`) and the project tempo, written as ONE `intent.batch` (one undo
 *     step) with `baseSeq` of the document read (a concurrent edit re-reads once; the contract lock is re-checked).
 *     A batch the core refuses for meta (`MODEL_LIMIT_EXCEEDED {kind: "meta"}`) is resubmitted without the genre and
 *     the dropped key is reported (D23 *Caps*).
 *   - `sas_project_notes_read` / `sas_project_notes_write`: the project journal, `notes.md` (`journal.get` /
 *     `journal.put` with `ifSha`), a side file: not undoable, answered at acceptance, durable at
 *     `event.sideFileChanged {committed: true}` (§8.1). The write waits (bounded) for that and says which it got.
 *
 * Envelopes keep the legacy tools' shapes (`changes`), plus `coreSeq` on intents.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { makeDomainEvent, type DomainEvent } from '../../../shared/types/domain-events';
import { activeCoreDocument, peekCoreDocumentStore } from '../../services/core-document-runtime';
import { coreScenes, findCoreScene, type CoreDocument, type CoreScene } from '../../services/core-document';
import type { CoreIntent, CoreWriteFailure } from '../../services/core-intents';
import { VIEW_MAY_LAG, coreWriteOptions, submitCoreIntents } from '../../services/core-write-context';
import { mkRemediation } from '../../services/next-steps-engine';
import { coreFailureResult } from '../lib/core-tool-result';
import { chordIntents, coreChordsFromLegacy, legacyFromCore, type LegacyChordEntry } from '../../services/core-chords';
import { coreSceneGenre, isMetaLimit, metaPatchIntent, metaPatchIsNoop, withoutMeta } from '../../services/core-meta';
import { coreSceneHasContractPrompt } from '../../services/core-scene-contract-service';
import { contractFillMode, type ContractFillMode } from '../../../shared/utils/contract-fill-mode';
import { coreSceneFor } from '../../services/core-musical-context';
import {
  awaitDurable,
  coreAppDataClient,
  sideFateNote,
  sideWriteTracker,
  JOURNAL_PATH,
  type SideWriteFate,
} from '../../services/core-app-data';
import { _internals as musicalContextParsers } from '../musical-context-tools';
import { findSceneBySelector } from '../lib/prerequisites';
import { TEMPO_MAX_BPM, TEMPO_MIN_BPM, isTempoInRange, tempoRangeDetails, tempoRangeMessage } from '../../../shared/constants/tempo-range';

export type CoreAppDataToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

const NOT_LOADED = 'The project document is not loaded yet.';
/** The legacy tempo range (tools/transport-controls.ts) and the core's (`crates/model/src/types.rs`). */
/** The legacy journal cap (tools/notes-tools.ts); the core's is 1 MiB, larger. */
export const NOTES_MAX_BODY_BYTES = 1_000_000;
/** How long a journal write waits for the core to say it is durable (an autosave is about 2 s). */
export const NOTES_DURABLE_WAIT_MS = 5_000;
/** Rework S7(b): how many times set_musical_context re-reads and re-plans after a SEQ_CONFLICT. */
export const SET_CONTEXT_SEQ_RETRIES = 3;

function notLoaded(action: string): OperationResult {
  return {
    success: false,
    action,
    message: NOT_LOADED,
    error: 'project_not_loaded',
    remediation: mkRemediation('no_project_bound', { reason: NOT_LOADED, fix: 'Wait for the project to finish opening, then retry.', retryable: true }),
  };
}

function invalid(action: string, message: string, error: string, suggestion: string): OperationResult {
  return { success: false, action, message, error, suggestion, remediation: mkRemediation('validation_failed', { reason: message, fix: suggestion, retryable: false }) };
}

/** The active loop-a scene (S5's one reader, `coreSceneFor`), else the first one (as S4's handlers pick it). */
function focusScene(doc: CoreDocument): CoreScene | null {
  return coreSceneFor(doc, null) ?? coreScenes(doc.project)[0]?.scene ?? null;
}

/** "Bb" survives the legacy parsers' upper-casing ("BB") as "Bb": a second B is never a note. */
function normaliseRoot(root: string): string {
  return /^[A-G]B$/.test(root) ? `${root[0]}b` : root;
}

const genreOf = coreSceneGenre;

// ---------------------------------------------------------------------------------------------------------------
// get_musical_context
// ---------------------------------------------------------------------------------------------------------------

/**
 * #615: the scene a musical-context call names (`scene`, an id or a name; `sceneId` is the same), resolved through the
 * one selector path (an ambiguous name is a clarification, never a guess). Absent: the focus scene, as before. The
 * focus does not follow scene_create, so an agent that just made a scene names it here instead of writing another.
 */
async function namedScene(params: Record<string, unknown>, action: string): Promise<{ sceneId?: string } | { fail: OperationResult }> {
  const raw = params.scene ?? params.sceneId;
  if (raw === undefined || raw === null || String(raw).trim() === '') return {};
  const found = await findSceneBySelector(String(raw), action);
  if (!found.ok) return { fail: found.errorResult };
  return { sceneId: found.sceneId };
}

/** Which scene a reply is about, by id and name, so a write to an unintended scene is visible to the caller. */
function sceneLabel(doc: CoreDocument | undefined, sceneId: string | undefined): { sceneId?: string; sceneName?: string } {
  const scene = doc && sceneId ? findCoreScene(doc.project, sceneId)?.scene : undefined;
  return scene ? { sceneId: scene.id, sceneName: scene.name } : {};
}

const getMusicalContext: CoreAppDataToolHandler = async (params) => {
  const action = 'get_musical_context';
  const named = await namedScene(params ?? {}, action);
  if ('fail' in named) return named.fail;
  const held = activeCoreDocument();
  if (!held) return notLoaded(action);
  const doc = held.doc;
  const scene = named.sceneId ? findCoreScene(doc.project, named.sceneId)?.scene ?? null : focusScene(doc);
  if (!scene) {
    return { success: false, action, message: 'The project has no scene', error: 'no_active_scene', remediation: mkRemediation('scene_not_found') };
  }
  const p = musicalContextParsers;
  const key = scene.key ? p.formatKey(scene.key.tonic, scene.key.mode) : null;
  const legacy = legacyFromCore(scene);
  const chordProgression = p.formatChords(legacy?.chords ?? null, scene.meter.num);
  const timeSignature = `${scene.meter.num}/${scene.meter.den}`;
  return {
    success: true,
    action,
    message: `Scene '${scene.name}' context: key=${key ?? 'unknown'}, bpm=${doc.project.tempo}, meter=${timeSignature}`,
    changes: { key, bpm: doc.project.tempo, timeSignature, chordProgression, genre: genreOf(scene), sceneId: scene.id, sceneName: scene.name },
  };
};

// ---------------------------------------------------------------------------------------------------------------
// set_musical_context
// ---------------------------------------------------------------------------------------------------------------

interface Plan {
  intents: CoreIntent[];
  changes: Record<string, unknown>;
  /** What the write depends on (re-checked after a concurrent edit). */
  fingerprint: string;
  events: DomainEvent[];
}

/** The shared contract rule, read from a core scene. */
export function coreContractFillMode(scene: CoreScene): ContractFillMode {
  return contractFillMode({
    genre: coreSceneGenre(scene),
    contractPrompt: coreSceneHasContractPrompt(scene) ? 'set' : null,
    chordProgression: { chords: scene.chords.segments },
  }, scene.tracks.length);
}

/**
 * #585: with tracks in the scene, the contract (key/chords/genre) is locked, except that a scene which has NO contract
 * yet (the composer's rule: a genre or a contract prompt, and chords) may have the missing parts filled in. Filling in
 * never changes what the tracks may already follow: a chord progression the scene has stays (only its genre may be
 * set), and this tool never writes the scene's bars or meter (tempo keeps its own, unchanged rule). Without this, a
 * scene that got tracks before a contract (make_beat's fallback, an agent's add_sample_track, a converted project)
 * could never get one: its panels list those tracks, but their add flows wait for a contract.
 * `null`: allowed. `'locked'`: the scene has a contract. `'chords_set'`: no contract, but key/chords asked while the
 * scene already has chords.
 */
export function contractFillRefusal(
  scene: CoreScene,
  args: { keyStr?: string; chordsStr?: string; genre?: string | null }
): 'locked' | 'chords_set' | null {
  const mode = coreContractFillMode(scene);
  if (mode === 'locked') return 'locked';
  if (mode === 'genreOnly' && (args.keyStr !== undefined || args.chordsStr !== undefined)) return 'chords_set';
  return null;
}

function buildContextPlan(
  action: string,
  doc: CoreDocument,
  sceneId: string,
  args: { bpm?: number; keyStr?: string; chordsStr?: string; genre?: string | null }
): Plan | { fail: OperationResult } {
  const scene = findCoreScene(doc.project, sceneId)?.scene;
  if (!scene) return { fail: { success: false, action, message: 'The scene is gone', error: 'scene_not_found', remediation: mkRemediation('scene_not_found') } };
  const contract = args.keyStr !== undefined || args.chordsStr !== undefined || args.genre !== undefined;
  const fill = contract && scene.tracks.length > 0 ? contractFillRefusal(scene, args) : null;
  if (fill === 'locked') {
    const reason = `The active scene has ${scene.tracks.length} track(s) — its contract (key/chords/genre) is locked once tracks exist.`;
    return {
      fail: {
        success: false,
        action,
        message: 'Cannot change key/chords/genre — the scene contract is locked (tracks exist)',
        error: 'Scene contract locked: the scene already has tracks',
        remediation: mkRemediation('validation_failed', {
          reason,
          fix: 'Delete the scene\'s tracks first (dsl_track_delete), create a new scene with the contract you want (scene_create), or keep the current contract. BPM-only updates are still allowed here.',
        }),
        suggestion: 'Delete the tracks, or create a new scene with the contract you want.',
      },
    };
  }
  if (fill === 'chords_set') {
    return {
      fail: {
        success: false,
        action,
        message: 'Cannot change key/chords — this scene has tracks and its chords are already set; only its genre can be filled in',
        error: 'Scene chords locked: the scene already has tracks',
        remediation: mkRemediation('validation_failed', {
          reason: `The scene has ${scene.tracks.length} track(s) and a chord progression they may follow, but no contract yet. Its missing genre can be set; its key and chords stay.`,
          fix: 'Call set_musical_context with genre only, or delete the scene\'s tracks first to change its key and chords.',
        }),
        suggestion: 'Set only the genre (set_musical_context genre="...").',
      },
    };
  }
  const intents: CoreIntent[] = [];
  const changes: Record<string, unknown> = {};
  const events: DomainEvent[] = [];
  const p = musicalContextParsers;
  if (args.bpm !== undefined && args.bpm !== doc.project.tempo) {
    intents.push({ command: 'project.setTempo', params: { bpm: args.bpm } });
    // N4: an event only for a real change.
    events.push(makeDomainEvent('bpm:changed', { bpm: args.bpm }));
  }
  if (args.bpm !== undefined) changes.bpm = args.bpm;
  const contractBefore = intents.length;
  if (args.chordsStr !== undefined || args.keyStr !== undefined) {
    const parsedKey = p.parseKey(args.keyStr as string);
    // N3: the legacy parse falls back to the whole string as a tonic ("Am" -> "AM"): say it is the KEY that is wrong.
    if (!/^[A-G][#Bb]?$/.test(parsedKey.tonic) || (parsedKey.mode !== 'major' && parsedKey.mode !== 'minor')) {
      return { fail: invalid(action, `Could not read the key "${String(args.keyStr)}"`, 'Key parse error', 'Pass the key as a note and major or minor, e.g. key="A minor" or key="F# major".') };
    }
    let entries: LegacyChordEntry[] | null = null;
    if (args.chordsStr !== undefined) {
      const tokens = p.parseChordTokens(args.chordsStr);
      if (tokens.length === 0) return { fail: invalid(action, 'Could not parse chord progression', 'Chords parse error', 'Use dash-separated chord symbols, e.g. "Am - F - C - G".') };
      const slotsPerBar = scene.meter.num;
      const usesCells = args.chordsStr.includes('|') || /(^|\s)[./%](\s|$)/.test(args.chordsStr.trim());
      const grid = usesCells
        ? p.expandCellsToDenseGrid(args.chordsStr, scene.lengthBars, parsedKey, slotsPerBar)
        : p.expandTokensToDenseGrid(tokens, scene.lengthBars, slotsPerBar);
      if (grid.length === 0) {
        return { fail: invalid(action, 'Could not parse chord progression', 'Chords parse error', 'Use dash-separated chords ("Am - F - C - G") or bar-cells ("Am | F . G7 .").') };
      }
      entries = grid.map((c) => ({ root: normaliseRoot(c.root), quality: c.quality, position: c.position }));
    }
    const current = legacyFromCore(scene);
    const conv = coreChordsFromLegacy(
      {
        key: { tonic: normaliseRoot(parsedKey.tonic), mode: parsedKey.mode },
        chords: entries ?? current?.chords ?? [],
        locked: scene.chords.locked,
        seed: scene.chords.seed,
      },
      scene
    );
    if (!conv.ok) return { fail: invalid(action, `Could not use these chords: ${conv.error}`, 'Chords parse error', 'Use note names A-G (with # or b) and short chord qualities.') };
    intents.push(...chordIntents(scene.id, scene, { chords: conv.chords, key: conv.key }));
    changes.key = args.keyStr;
    if (args.chordsStr !== undefined) changes.chords = args.chordsStr;
    if (conv.dropped.length > 0) changes.droppedChords = conv.dropped;
  }
  if (args.genre !== undefined) {
    const m = metaPatchIntent({ kind: 'scene', id: scene.id }, { 'app.genre': args.genre === '' ? null : args.genre });
    if (!m.ok) return { fail: invalid(action, `The genre cannot be stored: ${m.error}`, 'invalid_genre', 'Use a short genre tag (under 1 KiB).') };
    if (!metaPatchIsNoop(scene.meta, m.patch)) intents.push(m.intent);
    changes.genre = args.genre;
  }
  if (contract && intents.length > contractBefore) {
    events.push(makeDomainEvent('scene:musical-context-changed', { sceneId: scene.id, ...(args.keyStr ? { key: args.keyStr } : {}), ...(args.genre ? { genre: args.genre } : {}) }));
  }
  return { intents, changes, events, fingerprint: `${scene.tracks.length}:${scene.lengthBars}:${scene.meter.num}/${scene.meter.den}` };
}

function setMessage(changes: Record<string, unknown>): string {
  const parts: string[] = [];
  if (changes.bpm !== undefined) parts.push(`bpm=${String(changes.bpm)}`);
  if (changes.key) parts.push(`key=${String(changes.key)}`);
  if (changes.chords) parts.push(`chords=${String(changes.chords)}`);
  if (changes.genre !== undefined) parts.push(`genre=${String(changes.genre)}`);
  return `Updated scene context: ${parts.join(', ')}`;
}

/** Explicit-scene internal entry; the public tool retains its existing focus selection. */
export async function setCoreMusicalContextForScene(params: Record<string, unknown>, explicitSceneId?: string): Promise<OperationResult> {
  const action = 'set_musical_context';
  const bpm = params.bpm === undefined ? undefined : Number(params.bpm);
  const keyStr = typeof params.key === 'string' && params.key.trim() !== '' ? params.key : undefined;
  const chordsStr = typeof params.chords === 'string' && params.chords.trim() !== '' ? params.chords : undefined;
  const genre = typeof params.genre === 'string' ? params.genre : params.genre === null ? null : undefined;
  if (bpm === undefined && !keyStr && !chordsStr && genre === undefined) {
    return {
      success: false,
      action,
      message: 'No fields provided',
      error: 'At least one of bpm, key+chords, or genre must be provided',
      suggestion: 'Pass bpm=<n>, chords="..." with key="...", or genre="..." (or any combination).',
    };
  }
  if (bpm !== undefined && !isTempoInRange(bpm)) {
    return {
      success: false,
      action,
      message: tempoRangeMessage(params.bpm),
      error: 'BPM out of range',
      errorDetails: tempoRangeDetails(params.bpm),
      remediation: mkRemediation('unsupported_value', { reason: `A project's tempo is ${TEMPO_MIN_BPM}–${TEMPO_MAX_BPM} BPM.`, fix: `Choose a BPM from ${TEMPO_MIN_BPM} to ${TEMPO_MAX_BPM}.`, retryable: false }),
    };
  }
  if (chordsStr && !keyStr) {
    return { success: false, action, message: 'chords requires a key', error: 'Missing key', suggestion: 'Pass both key="A minor" and chords="Am - F - C - G" together.' };
  }
  const first = activeCoreDocument();
  if (!first) return notLoaded(action);
  const sceneId = explicitSceneId ?? focusScene(first.doc)?.id;
  if (!sceneId) return { success: false, action, message: 'The project has no scene', error: 'no_active_scene', remediation: mkRemediation('scene_not_found') };
  const args = { bpm, keyStr, chordsStr, genre };
  let firstPrint: string | null = null;
  // Rework S7(b): a panel's data writes bump the seq; a SEQ_CONFLICT re-reads and re-plans (the lock, tracks and meter
  // are re-checked by the fingerprint) up to SET_CONTEXT_SEQ_RETRIES times.
  for (let attempt = 0; attempt <= SET_CONTEXT_SEQ_RETRIES; attempt++) {
    const held = activeCoreDocument();
    if (!held) return notLoaded(action);
    const plan = buildContextPlan(action, held.doc, sceneId, args);
    if ('fail' in plan) return plan.fail;
    if (firstPrint === null) firstPrint = plan.fingerprint;
    else if (firstPrint !== plan.fingerprint) {
      const reason = 'Another edit changed the scene while this call ran. Nothing was written.';
      return { success: false, action, message: `'${action}' refused: ${reason}`, error: 'concurrent_mutation_rejected', remediation: mkRemediation('concurrent_mutation_rejected', { reason, fix: 'Re-read the context, then decide.', retryable: true }) };
    }
    if (plan.intents.length === 0) return { success: true, action, message: setMessage(plan.changes), changes: { ...plan.changes, unchanged: true }, ...(plan.events.length ? { events: plan.events } : {}) };
    let r = await submitCoreIntents(plan.intents, { baseSeq: held.doc.seq, baseEpoch: held.doc.openEpoch });
    let droppedMeta: string[] = [];
    if (!r.ok && isMetaLimit(r as CoreWriteFailure)) {
      const { kept, droppedKeys } = withoutMeta(plan.intents);
      droppedMeta = droppedKeys;
      if (kept.length === 0) return coreFailureResult(action, r as CoreWriteFailure, 'scene');
      r = await submitCoreIntents(kept, { baseSeq: held.doc.seq, baseEpoch: held.doc.openEpoch });
    }
    if (r.ok) {
      const lag = r.data.caughtUp ? {} : { viewMayLag: true, note: VIEW_MAY_LAG };
      return {
        success: true,
        action,
        message: setMessage(plan.changes),
        changes: { ...plan.changes, coreSeq: r.data.seq, ...(droppedMeta.length ? { droppedMeta, note: `Not stored (over the project's meta limit): ${droppedMeta.join(', ')}` } : {}), ...lag },
        ...(plan.events.length ? { events: plan.events } : {}),
      };
    }
    const f = r as CoreWriteFailure;
    if (attempt >= SET_CONTEXT_SEQ_RETRIES || f.errorCode !== 'SEQ_CONFLICT') return coreFailureResult(action, f, 'scene');
    const store = peekCoreDocumentStore();
    if (store?.getDocument()) await store.resync();
  }
  return notLoaded(action);
}

const setMusicalContext: CoreAppDataToolHandler = async (params) => {
  const named = await namedScene(params ?? {}, 'set_musical_context');
  if ('fail' in named) return named.fail;
  const r = await setCoreMusicalContextForScene(params, named.sceneId);
  if (!r.success) return r;
  const doc = activeCoreDocument()?.doc;
  const label = sceneLabel(doc, named.sceneId ?? (doc ? focusScene(doc)?.id : undefined));
  return { ...r, ...(label.sceneName ? { message: `Scene '${label.sceneName}': ${r.message}` } : {}), changes: { ...(r.changes ?? {}), ...label } };
};

// ---------------------------------------------------------------------------------------------------------------
// The project journal (notes.md, a side file)
// ---------------------------------------------------------------------------------------------------------------

const notesRead: CoreAppDataToolHandler = async () => {
  const action = 'sas_project_notes_read';
  const r = await coreAppDataClient().journalGet();
  if (!r.ok) return coreFailureResult(action, r as CoreWriteFailure, 'project');
  const exists = r.data.sha !== null;
  return {
    success: true,
    action,
    message: exists ? `Read ${r.data.body.length} char(s) of journal` : 'No journal entries yet',
    // `updatedAt` is not served by the core (the journal's history is the package's); the sha identifies the body.
    changes: { body: r.data.body, updatedAt: null, exists, sha: r.data.sha },
  };
};

function fateChanges(fate: SideWriteFate): Record<string, unknown> {
  const note = sideFateNote(fate);
  return { durability: fate, ...(note ? { note } : {}) };
}

const notesWrite: CoreAppDataToolHandler = async (params) => {
  const action = 'sas_project_notes_write';
  const body = params.body;
  if (typeof body !== 'string') {
    return { success: false, action, message: 'body must be a string', error: 'invalid_body', suggestion: 'Pass body as a string. For binary data, use a different tool.' };
  }
  const mode = (params.mode as string | undefined) ?? 'append';
  if (mode !== 'append' && mode !== 'replace') return { success: false, action, message: `mode must be 'append' or 'replace', got '${mode}'`, error: 'invalid_mode' };
  const client = coreAppDataClient();
  const actor = coreWriteOptions().actor;
  for (let attempt = 0; attempt < 2; attempt++) {
    const cur = await client.journalGet();
    if (!cur.ok) return coreFailureResult(action, cur as CoreWriteFailure, 'project');
    const previous = cur.data.body;
    const next = mode === 'replace' ? body : previous.length === 0 ? body : `${previous}\n${body}`;
    const totalBytes = Buffer.byteLength(next, 'utf-8');
    if (totalBytes > NOTES_MAX_BODY_BYTES) {
      return {
        success: false,
        action,
        message: `Total body size ${totalBytes} bytes exceeds limit ${NOTES_MAX_BODY_BYTES}`,
        error: 'body_too_large',
        changes: { existingBytes: Buffer.byteLength(previous, 'utf-8'), incomingBytes: Buffer.byteLength(body, 'utf-8') },
        suggestion: 'Read the current body, summarize older entries into a condensed top section, then replace.',
      };
    }
    // CAS against what was read: another writer's append between the read and this put is never overwritten. A
    // journal that did not exist is created with `ifSha: null` (rework S1: the core's "must not exist").
    const put = await client.journalPut(next, { actor, ifSha: cur.data.sha });
    if (!put.ok) {
      if (put.errorCode === 'SIDE_CONFLICT' && attempt === 0) continue;
      return coreFailureResult(action, put as CoreWriteFailure, 'project');
    }
    const fate = put.data.sha ? await awaitDurable(sideWriteTracker().track(JOURNAL_PATH, put.data.sha), NOTES_DURABLE_WAIT_MS) : 'committed';
    if (fate === 'failed' || fate === 'abandoned') {
      return {
        success: false,
        action,
        message: sideFateNote(fate) ?? 'The journal could not be saved.',
        error: fate === 'failed' ? 'write_failed' : 'project_closed',
        changes: { mode, ...fateChanges(fate) },
      };
    }
    return {
      success: true,
      action,
      message: `Wrote ${Buffer.byteLength(body, 'utf-8')} byte(s) (${mode}); journal now ${totalBytes} byte(s)`,
      changes: { mode, bytesWritten: Buffer.byteLength(body, 'utf-8'), totalBytes, updatedAt: null, sha: put.data.sha, ...(put.data.staged ? { staged: true } : {}), ...fateChanges(fate) },
    };
  }
  const reason = 'Another writer changed the journal twice while this call ran. Nothing was written.';
  return { success: false, action, message: reason, error: 'concurrent_mutation_rejected', remediation: mkRemediation('concurrent_mutation_rejected', { reason, fix: 'Read the journal again, then write.', retryable: true }) };
};

/** The S6 tools' core handlers (spread into CORE_TOOL_HANDLERS). */
export const CORE_APP_DATA_TOOL_HANDLERS: Readonly<Record<string, CoreAppDataToolHandler>> = {
  get_musical_context: getMusicalContext,
  set_musical_context: setMusicalContext,
  sas_project_notes_read: notesRead,
  sas_project_notes_write: notesWrite,
};

/** The S6 core-routed tools that only read. */
export const CORE_APP_DATA_READS: readonly string[] = ['get_musical_context', 'sas_project_notes_read'];
