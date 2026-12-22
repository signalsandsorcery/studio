/**
 * Document dirty-tracking — "does the current project have changes not yet
 * written to its portable `.sas` document?"
 *
 * ## Why this exists
 *
 * S&S has a TWO-TIER persistence model:
 *
 *   1. The engine working file (`<userData>/projects/*.sasproj`, the legacy engine EDIT
 *      XML) auto-saves continuously (debounced) — the local crash safety net.
 *   2. The portable `.sas` bundle (the file the user backs up) only updates on
 *      an EXPLICIT save (⌘S / project_save / project_save_as) or a Save prompt.
 *
 * "Dirty" is defined against tier 2: the moment the current project diverges
 * from its last portable-`.sas` export, it is dirty. Marking clean happens on a
 * successful portable save; a fresh document (open / switch / new) starts clean.
 *
 * ## How it tracks
 *
 * Every state mutation flows through `ToolRegistry.execute()`, which relays the
 * tool's typed domain events onto the `DomainEventBus` (see tool-registry.ts).
 * The document-model IPC handlers (project:save / project:open) emit their own
 * `project:*` events directly. So a SINGLE `subscribeAll` listener on the bus
 * sees every mutation, every save, and every document switch — no per-callsite
 * wiring, no coupling into `ToolRegistry`.
 *
 * Each event type is classified into exactly one bucket:
 *   - `clean`     → portable `.sas` now matches state (project:saved/exported)
 *   - `reset`     → a fresh document was loaded (project:created/switched/imported)
 *   - `transient` → playback / performance / device / app-settings — NOT document
 *                   content, so it must NOT dirty the doc (else the user is
 *                   prompted after merely pressing play or moving a deck fader)
 *   - `dirty`     → real document-content mutation
 *
 * The four sets are exhaustive and disjoint over the `DomainEvent` union; the
 * guard test (`document-dirty-service.test.ts`) parses `domain-events.ts` and
 * fails if a new event type is unclassified. At runtime an unclassified event is
 * treated as `dirty` (fail-safe: better a spurious prompt than a lost change).
 */

import type { DomainEvent } from '../../shared/types/domain-events';
import { DomainEventBus } from './domain-event-bus';

export interface DocumentDirtyState {
  /** The project the dirty flag currently applies to (the bound/active one). */
  projectId: string | null;
  /** True when there are changes not yet written to the portable `.sas`. */
  dirty: boolean;
}

export type EventDirtyClass = 'clean' | 'reset' | 'transient' | 'dirty' | 'unclassified';

/** Portable `.sas` was written → state and file now agree. */
export const CLEAN_EVENTS: ReadonlySet<string> = new Set<string>([
  'project:saved',
  'project:exported',
]);

/** A fresh document became the active one → new clean baseline. */
export const RESET_EVENTS: ReadonlySet<string> = new Set<string>([
  'project:created',
  'project:switched',
  'project:imported',
]);

/**
 * Playback / performance / device / app-level events. These flow through the
 * same bus but do NOT change the saved document, so they must never dirty it.
 * Kept deliberately explicit (not a wildcard on `deck:*` etc.) so a new event
 * in one of these families is force-classified by the guard test rather than
 * silently swept in.
 */
export const TRANSIENT_EVENTS: ReadonlySet<string> = new Set<string>([
  // Explicit close unbinds synchronously in the session. The registry may
  // deliver its outgoing id after a newer project (even the same path) opens.
  'project:closed',
  // Rearranging panels neither edits the document nor saves pending changes.
  'panel:order-changed',
  // Ableton export side-artifacts (don't alter the S&S document)
  'ableton:export-completed',
  'ableton:exports-cleared',
  // The local arrangement (S-061): persisted to the DB on every edit and not
  // (yet) part of the .sasproj document; its transport is playback state.
  'arrangement:edited',
  'arrangement:transport',
  // Its cloud sync (S-065): remote state, never document content.
  'arrangement:synced',
  // Its session clipboard (S-097): memory only, never document content.
  'arrangement:clipboard',
  // S-406: the song lyric document, like the arrangement it belongs to — a plugin_data row written on every
  // edit and carried by the next .sas save; a words edit must not raise a Save prompt on its own.
  'lyrics:changed',
  // The goal ledger (S-388): persisted to the DB on every write and carried by
  // the next .sas save, like the local arrangement above; an agent recording a
  // decision or a memory must not raise a Save prompt.
  'goal:created',
  'goal:updated',
  'goal:status-changed',
  'goal:decision-recorded',
  'goal:rebuilt',
  'memory:written',
  'memory:retired',
  // S-392: runs live under ~/.signals-and-sorcery/runs and consent decisions in the intent log — neither is
  // document content.
  'run:started',
  'run:ended',
  'consent:decided',
  // Audio device / routing (app + hardware config, not document content)
  'audio-device:changed',
  'audio-routing:applied',
  // S-533: the engine core's plugin host state (engine runtime, not document content)
  'plugin-host:changed',
  // Clip launcher / performance session
  'clip-launcher:enabled-changed',
  'clip-launcher:quantisation-changed',
  // Decks = live performance + playback surface
  'deck:loop-bars-changed',
  'deck:play',
  'deck:queue-changed',
  'deck:scene-loaded',
  'deck:state-changed',
  'deck:stop',
  // Input monitoring
  'input:gain-changed',
  'input:monitoring-changed',
  // Global sample library (project-independent)
  'library:synced',
  'pack:download-state',
  'pack:installed',
  'pack:removed',
  // Plugin MANAGER (which generator plugins are enabled — app-level)
  'plugin:disabled',
  'plugin:enabled',
  'plugin:installed',
  'plugin:removed',
  // Recording lifecycle (the produced track emits track:created separately)
  'recording:started',
  'recording:stopped',
  // Render cache housekeeping
  'render:cache-pruned',
  'render:cache-stale',
  'render:cache-updated',
  // Scene navigation / performance queueing (not composition)
  'scene:activated',
  'scene:queued',
  // Sub-loop window (loop markers) = ephemeral playback state (in-memory in
  // scene-loop-range-service, resets on relaunch) — never document content.
  'scene:loop-range-changed',
  // App settings
  'settings:changed',
  // Warning, not a mutation
  'track:file-missing',
  // Alt-group rotation pin = transient playback state (in-memory, resets on
  // relaunch) — membership changes are the dirty sibling below.
  'track:alt-group-pin-changed',
  // Transport playback
  'transport:play',
  'transport:stop',
  // Workflow summary (its constituent steps emit the real mutation events)
  'workflow:completed',
  // Deleting a DIFFERENT project does not dirty the open document
  'project:deleted',
  // S-485: a core project's document changed. The core commits it itself (within its debounce; project.close commits
  // the rest), so there is no portable file to fall behind and no save prompt (doc 12 §2.2).
  'core:document-changed',
]);

/** Real document-content mutations (the reason the `.sas` would need re-saving). */
export const DIRTY_EVENTS: ReadonlySet<string> = new Set<string>([
  'bpm:changed',
  'bus:updated',
  'plugin:data-changed',
  'preset:loaded',
  'sample-track:created',
  'sample-track:deleted',
  'sample-track:updated',
  'sample:imported',
  'scene:bars-changed',
  'scene:created',
  'scene:deleted',
  'scene:musical-context-changed',
  'scene:mute-changed',
  // S-374: the scene level persists (plugin_data 'sas.scene') and rides the .sas.
  'scene:level-changed',
  'scene:renamed',
  'scene:time-signature-changed',
  'track:created',
  'track:deleted',
  // Freeze/unfreeze mutate the engine edit (stem clip + chain enable state)
  // and the track_freezes table — the document needs re-saving.
  'track:frozen',
  'track:unfrozen',
  'track:fx-chain-loaded',
  'track:fx-changed',
  'track:instrument-changed',
  'track:midi-generated',
  'track:midi-written',
  'track:mute-changed',
  'track:output-changed',
  'track:pan-changed',
  'track:audio-clip-changed',
  'track:renamed',
  'undo:applied',
  'track:role-changed',
  // Alt-group MEMBERSHIP persists (tracks.alt_group_id/order → .sasproj)
  'track:alt-group-changed',
  'track:scene-changed',
  'track:solo-changed',
  'track:volume-changed',
  'audio-texture:generated',
]);

/** Classify a domain-event type into its dirty bucket. Pure. */
export function classifyEvent(type: string): EventDirtyClass {
  if (CLEAN_EVENTS.has(type)) return 'clean';
  if (RESET_EVENTS.has(type)) return 'reset';
  if (TRANSIENT_EVENTS.has(type)) return 'transient';
  if (DIRTY_EVENTS.has(type)) return 'dirty';
  return 'unclassified';
}

// ── Module state (one active document at a time) ───────────────────────────

let dirty = false;
/** #606: bumped on every dirty mark, so a save can tell whether an edit landed while it ran. */
let dirtyGeneration = 0;
let currentProjectId: string | null = null;
let broadcaster: ((state: DocumentDirtyState) => void) | null = null;
let unsubscribe: (() => void) | null = null;

function snapshot(): DocumentDirtyState {
  return { projectId: currentProjectId, dirty };
}

/** Apply a dirty transition, broadcasting only on an actual change. */
function applyDirty(next: boolean, projectId?: string | null): void {
  if (next) dirtyGeneration++;
  const projectChanged = projectId !== undefined && projectId !== currentProjectId;
  if (projectId !== undefined) currentProjectId = projectId;
  if (dirty === next && !projectChanged) return; // no-op — avoid redundant broadcasts
  dirty = next;
  try {
    broadcaster?.(snapshot());
  } catch (err) {
    console.warn('[documentDirty] broadcaster threw:', err);
  }
}

/** Feed one domain event through the classifier. Exported for tests. */
export function handleDomainEvent(event: Pick<DomainEvent, 'type' | 'payload'>): void {
  // Core Save and Save As have already accounted for in-flight edits. Their notices
  // can arrive after a new edit or a switch, so must not reset the active document.
  if ((event.type === 'project:saved' || event.type === 'project:switched') &&
      event.payload && typeof event.payload === 'object' &&
      'dirtyStateHandled' in event.payload && event.payload.dirtyStateHandled === true) return;
  const kind = classifyEvent(event.type);
  switch (kind) {
    case 'reset': {
      const pid = (event.payload as { projectId?: unknown } | undefined)?.projectId;
      applyDirty(false, typeof pid === 'string' ? pid : currentProjectId);
      return;
    }
    case 'clean':
      applyDirty(false);
      return;
    case 'transient':
      return;
    case 'dirty':
      applyDirty(true);
      return;
    case 'unclassified':
      // Fail safe: an event we forgot to classify is treated as a real change
      // so we never silently drop a mutation. The guard test catches this in CI.
      console.warn(
        `[documentDirty] Unclassified domain event "${event.type}" — treating as dirty. ` +
          'Add it to a bucket in document-dirty-service.ts.'
      );
      applyDirty(true);
      return;
  }
}

/**
 * Begin listening to the DomainEventBus. Idempotent. Call once at main-process
 * startup (after the bus exists).
 */
export function initDocumentDirtyTracking(): void {
  if (unsubscribe) return;
  unsubscribe = DomainEventBus.getInstance().subscribeAll((event: DomainEvent) => {
    handleDomainEvent(event);
  });
}

/**
 * Register the callback that pushes dirty-state changes to the renderer (the ●
 * indicator). Wired in main/index.ts to `mainWindow.webContents.send`.
 */
export function setDocumentDirtyBroadcaster(
  fn: ((state: DocumentDirtyState) => void) | null
): void {
  broadcaster = fn;
}

export function isDocumentDirty(): boolean {
  return dirty;
}

export function getDocumentDirtyState(): DocumentDirtyState {
  return snapshot();
}

/**
 * Force the flag clean for a project (e.g. a fresh bind at startup, or right
 * after a successful portable save that didn't come through the bus).
 */
export function markDocumentClean(projectId?: string | null): void {
  applyDirty(false, projectId ?? currentProjectId);
}

/**
 * #606: the mark an explicit save takes BEFORE it asks for the write (pass it to `markDocumentSaved`). A core project's
 * Save (`saveCoreProject`, the project menu's and the tool's) reaches the core directly, not through the bus.
 */
export function documentSaveMark(): number {
  return dirtyGeneration;
}

/**
 * #606 (D-872: never show saved when not saved): the save that took `mark` succeeded. The flag clears only when no
 * edit was marked since the mark (an edit that landed while the save ran may not be in what it wrote). Returns
 * whether it cleared. A failed save never calls this, so the flag stays as it is.
 */
export function markDocumentSaved(mark: number): boolean {
  if (mark !== dirtyGeneration) return false;
  applyDirty(false);
  return true;
}

/** Move the dot to the new binding synchronously. Only the pre-copy edits are known to be saved. */
export function adoptSavedCopy(projectId: string, mark: number): void {
  applyDirty(dirtyGeneration !== mark && dirty, projectId);
}

/** Closing ends ownership even if the close reported an unsaved tail. */
export function releaseClosedDocument(projectId: string): void {
  if (currentProjectId === null || currentProjectId === projectId) applyDirty(false, null);
}

/** Force the flag dirty (escape hatch for mutations that bypass the bus). */
export function markDocumentDirty(projectId?: string | null): void {
  applyDirty(true, projectId ?? currentProjectId);
}

/** Test-only: tear down subscription and reset all state. */
export function __resetDocumentDirtyForTesting(): void {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  dirty = false;
  dirtyGeneration = 0;
  currentProjectId = null;
  broadcaster = null;
}
