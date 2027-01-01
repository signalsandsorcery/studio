/**
 * S-483 (L5 slice S2, doc 12 §2.2 / §2.5): the lifecycle of a core project (a `.sasproject` package the engine core
 * owns): open, new, save, save as, close, quit, crash recovery, notices, the library index and the merged project
 * list.
 *
 * The open (doc 12 §2.2 "Open", core column), as reworked after mgmt's red team (B1, B2):
 *   1. CHECK FIRST, close nothing yet: the target package (`.sasproject` in any ASCII case, not in a cloud-synced folder,
 *      a folder holding a readable manifest; for New, a free name).
 *   2. transport stop → close the outgoing core project (`project.close`, which always commits) → the same
 *      project-switch cleanup a legacy switch ran (`cleanupForProjectSwitch`: the arrangement released, editors
 *      closed, the pool drained, every plugin host re-keyed). #591 C: a legacy project is never the outgoing one
 *      (the app opens none), so its pre-switch save and legacy rollback are gone.
 *   3. `project.open {path}` (or `project.new`) → `project.snapshot`.
 *   4. Any failure in 3 rolls back: the outgoing core project is reopened through `project.open`, and the result
 *      says why and what was restored. S-880 P10b: the core is the only engine, so an
 *      open never swaps engines (the legacy-engine switch and its preflight are gone).
 *   5. adopt: the state, the in-memory binding, the library index, a synthetic `projectLoaded`, `project:switched`.
 *
 * Invariants:
 *   - `prepareLegacyOpen` refuses every legacy project (D-672: no converter ships).
 *   - A core project never writes the music DB (`sas-music-engine.db`): the in-memory binding is updated, never a
 *     row, and `resolveBoundProject()` answers null while a core project is open (B1).
 *   - Nothing here autosaves or prompts: the core commits within its debounce and `project.close` commits the rest.
 *
 * Every dependency is injected (`CoreProjectSessionDeps`), so the tests drive it over a recorded core transcript.
 *
 * S-485 (S3): the open also fills the read model (`CoreDocumentStore`, through the optional `document` hooks) from
 * the same `project.snapshot` the head is read from, before the panels are told the project loaded. Every core event
 * is forwarded to it (buffered through the open window); close clears it; Save As hands it the copy's snapshot.
 */

import { SAVE_AS_PROGRESS } from './save-as-copy';
import { cutText } from '../../shared/cut-text';
import { copyMadeOfOpenSong, lostFilesMessage, lostFilesOf, type LostFile } from './lost-files';
import { diskSpaceMessage, isDiskFullText } from '../../shared/disk-space-message';
import { isDriveGoneText, mayBeDriveGoneText } from '../../shared/drive-gone';
import { isFolderClosedText } from '../../shared/folder-closed';
import { withoutDeviceName } from '../../shared/path-name';
import { SYSTEM_WORDS } from '../../shared/system-words';
import { randomUUID } from 'crypto';
import { newProjectScene } from './core-default-scene';
import { clearCorePluginHostView, currentPluginHostView, seedCorePluginHostView } from './core-plugin-host';
import { beginCloseAttempt, closeStatusFields, noteProjectAdopted, readUnsavedClose, rememberUnsavedClose, resetCloseStatus } from './core-close-status';
import { assertCoreOperationCurrent } from './core-operation-guard';
import { coreGoalsOnEvent } from './goals/core-goal-events';
import * as fs from 'fs';
import { legacyOpenRefusal } from './convert/run-lock';
import * as os from 'os';
import * as path from 'path';
import {
  coreProjectId,
  isSasprojectPath,
  sasprojectFolderName,
  SASPROJECT_EXTENSION,
  type ProjectRef,
} from '../../shared/types/project-ref';
import { canonicalPackagePath } from '../library/package-path';
import type { LibraryIndex, LibraryProjectRow } from '../library/library-index';
import type { CoreCallResult, CoreCloseReply, CoreOpenReply, CoreProjectClient, CoreRefusal, CoreSaveWarning, CoreSnapshotHead } from './core-project-client';
import {
  closeUnsavedMessage,
  COMMIT_CLEARED_NOTICE_KINDS,
  isRefusal,
  saveRefusedMessage,
  type CoreCloseOutcome,
  INFORMATIONAL_NOTICE_REASONS,
  noticeBanner,
  openNoticeBanners,
  READ_ONLY_NOTICE_KINDS,
  isWriteFailedReadOnly,
  keepUnsavedAdvice,
  unsavedCause,
  unsavedInMemoryMessage,
  type UnsavedInMemory,
  saveAsAfterWriteFailedMessage,
  saveAsReadOnlyMessage,
  saveReadOnlyMessage,
  stickyBanner,
  withKeptFolder,
  withLaterEdits,
  withSaveTime,
  withConvertedSceneNames,
  withStemPluginNames,
  type CoreProjectBanner,
} from './core-project-notices';
import { LOST_TOAST_KEY } from './output-loss-follow';
import { insideStudio, insideStudioRefusal } from './studio-folder';
import {
  applyPlaybackNotice,
  busPhrase,
  ENGINE_NOTICE_COOLDOWN_MS,
  engineNoticeBanner,
  engineNoticeKey,
  isEngineNotice,
  playbackEventsBanner,
  playbackSummary,
  pruneResolvedIssues,
  PLAYBACK_EVENT_KINDS,
  PLAYBACK_NOTICE_KINDS,
  type CoreNoticeNames,
  type CorePlaybackIssue,
} from './core-playback-notices';
import { CHILD_DIED_GATHER_MS, EDITOR_EVENT_NAMES, childDiedBanner, editorEventStep, isMasterMonitorEvent } from './core-editor-notices';
import { emptyTrashDoneText, emptyTrashQuestion, emptyTrashRefusalText, readCoreSetAside, readCoreTrashTotals, setAsideText, trashSizeText, type CoreSetAsideSummary, type CoreTrashTotals } from './core-trash';
import {
  coreEngineStartGeneration,
  currentBindingRevision,
  coreIdentityUnavailable,
  getCurrentCoreProject,
  isCoreProjectClosing,
  isCoreProjectOpening,
  setCoreIdentityUnavailable,
  setCoreProjectClosing,
  setCoreProjectOpening,
  setCurrentCoreProject,
  setCoreSessionListening,
  takeHeldEngineNotices,
  tellCoreWriteResumed,
  updateCurrentCoreProject,
  notifyCoreProjectMoved,
  type CoreProjectNotice,
  type CoreProjectState,
} from './core-project-state';
import { NEW_ENGINE_FOLDER_NAME } from './new-project-engine';
import { enginesEnded } from './engine-gone';
import type { ProjectPlace } from './song-transition-files';
import { chooseCopyQuestion, IDENTITY_BUSY_REOPEN_DELAYS_MS, identityRow, resolveIdentityRefusal, type CoreIdentity, type IdentityRow } from './core-identity';
import { coreAppDataBeforeClose, coreAppDataClient, coreAppDataOnClose, coreAppDataOnEvent } from './core-app-data';
import { onFreshCoreDocumentId, type PushGateDeps } from './core-cloud-identity';
import { DATABASE_FILE_REFUSED, DATABASE_FILE_REFUSED_MESSAGE } from './database-file-refused';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { adoptSavedCopy, documentSaveMark, markDocumentSaved, releaseClosedDocument } from './document-dirty-service';

/** doc 12 §1.1: a legacy project (DB row or `.sas`) under `core-only`. */
/** D-672: the app ships no converter; a legacy project is refused, its file untouched. */
export const REFUSE_LEGACY_IN_CORE_ONLY = 'This project was made with version 5.1 or earlier. This version cannot open or convert it yet. Nothing was opened or changed.';
/** D-672: the error code every legacy-project refusal carries (tools, HTTP, IPC). */
export const LEGACY_PROJECT_REFUSED_CODE = 'LEGACY_REFUSED' as const;
/** doc 12 §1.1: the chip and tooltip of a legacy project in `core` mode. */
export const LEGACY_ENGINE_LABEL = 'Legacy engine';
export const LEGACY_ENGINE_TOOLTIP =
  'This project was made with version 5.1 or earlier. This version cannot open or convert it yet.';

/** doc 12 §2.2 Quit and §8.1: the close is bounded (10 s) so a wedged core can never hold the quit. */
export const CORE_QUIT_CLOSE_BOUND_MS = 10_000;
/**
 * Re-read S-G: the quit's whole core part (waiting for a transition in flight + the close) is bounded by this. The
 * wait gets what the close bound leaves (5 s). A Save As copy still running then is cut by the engine stop; the core
 * sweeps a stale save-as temp folder beside the package at its next open or save-as (ADR 0006 C-7 S4).
 */
export const CORE_QUIT_TOTAL_BOUND_MS = 15_000;
/** Re-read N3: the core's switch barrier drains in-flight writes for about 2 s; a core→core open waits it out once. */
export const CORE_SWITCH_DRAIN_MS = 2_500;
/** The placeholder legacy switch target while no legacy project is bound by a core open (re-read S-A). */
export const CORE_BINDING_SENTINEL = 'core:<no legacy project>';
/** Red team S8: at most one library refresh per this window while the user edits (plus one at close). */
export const COMMIT_REFRESH_MIN_INTERVAL_MS = 30_000;
/** The notices kept on the open project (oldest dropped first). */
export const MAX_KEPT_NOTICES = 50;
/** S-761 (red team F1): one-off playback events arriving within this window are one burst: one toast per kind. */
export const PLAYBACK_EVENT_BURST_MS = 150;
/** A plug-in that moves by itself makes one burst after another: they are counted, and told again only after this time. */
export const PLAYBACK_EVENT_QUIET_MS = 5000;
/** S-761: the notices of one burst kept per kind for its words (the rest are only counted). */
export const MAX_BURST_EVENTS = 64;

export interface CoreSessionToast {
  type: 'error' | 'warning' | 'info' | 'success';
  title: string;
  message: string;
  duration?: number;
  action?: { label: string; id: 'show-folder'; path: string } | { label: string; id: 'save-as' };
}

/** The in-memory legacy binding (state machine + binding cache); never a DB row. */
export interface CoreBindingInfo {
  projectId: string;
  projectName: string;
  path: string;
}

export interface CoreProjectSessionDeps {
  reserveRecordingProjectChange?: () => (() => void) | undefined;
  client: CoreProjectClient;
  library(): LibraryIndex;
  /** B1: the project-switch cleanup every switch runs (arrangement released, editors, pool, plugin hosts re-keyed). */
  cleanupForSwitch(): Promise<void>;
  /**
   * Release the in-memory legacy binding for a core project (null: a core open is starting; the log names
   * CORE_BINDING_SENTINEL). Writes no DB row.
   */
  applyBinding(info: CoreBindingInfo | null): void;
  /** Re-read S-E: the library index changed after a background rebuild (the project list may reload). */
  notifyLibraryChanged?(): void;
  emitSwitched(projectId: string, dirtyStateHandled?: true): void;
  /** The synthetic `projectLoaded` engine event, so every panel reloads. */
  emitProjectLoaded(): void;
  toast(t: CoreSessionToast): void;
  /** Where new core projects go (doc 12 §6 Q3: `~/Music/Signals and Sorcery/`). */
  defaultProjectsFolder(): string;
  /** The user's home (the cloud-folder preflight looks under it). */
  homeDir(): string;
  now(): Date;
  log(message: string): void;
  warn(message: string): void;
  /** S-485: the read model. Absent: the lifecycle runs alone (the S2 tests). */
  document?: CoreDocumentHooks;
  /**
   * S-516: a scene's name in the held document (null: unknown), so `deckClonesConverted` can name the kept scene.
   * Absent: the notice says "a performance-deck copy".
   */
  sceneName?(sceneId: string): string | null;
  /**
   * S-533: the held document's names (tracks, slots) for the playback notices, or null while no document is held.
   * Absent: the notices say "a plugin" / "a sampler", and no plugin issue is cleared by the document.
   */
  noticeNames?(): CoreNoticeNames | null;
  /** S-516 (N-c NC8): the package's set-aside edits in `trash/` (read-only). Absent: none are shown. */
  readSetAside?(packagePath: string): CoreSetAsideSummary | null;
  /**
   * S-496 (D-354, NS4): ask the user a question; resolves the chosen button's index (the last button cancels).
   * Absent: no dialog is shown (the identity row still says what is needed).
   */
  ask?(q: { title: string; message: string; detail?: string; buttons: string[] }): Promise<number>;
  /** Rework S8 / NN2: can a window show a question now (a visible window)? Absent: whenever `ask` exists. */
  interactive?(): boolean;
  /** Re-read NS2: true while the transport plays or an agent run is active (a busy retry then waits). */
  deferBusyRetry?(): boolean;
  /** S-496: a fresh cloud documentId (reidentified, Save As, resolveIdentity keep:false): drop its sync state. */
  freshDocumentId?(documentId: string): void;
  /** The same moment, for what is kept beside a project on this computer: the copy begins with what its original had. */
  copiedProject?(from: ProjectPlace, to: ProjectPlace): void;
  /**
   * S-502 (S7): the arrangement session moved (an open adopted, or a close finished): the arrangement client forgets
   * its heads, and after an open the in-flight remote chunk is re-sent and the song lyrics reconciled (D28).
   * Absent: nothing (the S2..S6 tests).
   */
  arrangementSession?(kind: 'opened' | 'closed', state?: CoreProjectState): void;
  /**
   * S-504 (D31, obligation 8): an open adopted: the opened document's in-flight intent batches (persisted before a
   * lost reply or a restart) are re-sent exactly and resolved. Never blocks the open. Absent: nothing.
   */
  intentSession?(kind: 'opened'): void;
  /** #683: the first scene `project.new` makes the project with, so it is never open without one or undoable. */
  firstScene?(): Record<string, unknown>;
  /**
   * The fallback for a core that ignores `project.new`'s `scene` (a project that holds a scene is left alone).
   * Trial 1 (2026-11-12): a New just opened a fresh package: make its default scene (core-default-scene.ts), the way a
   * legacy New does. Never fails the New (a failure is logged). Absent: the package stays as the core made it.
   */
  seedNewProject?(): Promise<void>;
  /**
   * Trial 1 r3 (red team follow-up 4, D-392): an open adopted: tell the renderer each deck's persisted session state
   * (the core's `session.json` mute), so the deck shows the truth after a reopen. Absent: nothing is sent.
   */
  announceDeckSession?(): void;
}

/** S-485: the read model's side of the lifecycle (core-document-runtime.ts implements it). */
export interface CoreDocumentHooks {
  /** The open is about to read its snapshot: drop the old document and buffer events until `adopt` (red team S1c). */
  opening(): void;
  /** Hold the open's snapshot (the raw `project.snapshot` result) for project `projectId`, then replay the buffer. */
  adopt(raw: unknown, projectId: string): { ok: true } | { ok: false; error: string };
  clear(): void;
  /** Every core event (the store ignores what it does not know, and everything while it holds nothing). */
  onEvent(eventName: string, params: Record<string, unknown>): void;
  /** Save As moved the package: the id string changed; `raw` is the snapshot read after the move (one read, N4). */
  movedTo(projectId: string, raw?: unknown): void;
  /** Save As is about to run (the copy gets its own uuid: not a foreign document, round 3 N-5). */
  savingAs(): void;
  /** Save As was refused or failed: the document `savingAs` set aside is still the open one (its uuid returns). */
  saveAsRefused?(): void;
  /**
   * S-614: hear the head of every snapshot the read model reads (its resync after a reconnect included), so the
   * session restores `refused` without a read of its own. Absent: the session does not restore from the store.
   */
  observeSnapshotHeads?(listener: (head: CoreSnapshotHead) => void): () => void;
}

export interface CoreOpenHooks {
  broadcastLoadingState?: (loading: boolean) => void;
  /** Set false to suppress the `project:switched` emit (a tool returns the event through the registry). */
  emitSwitchedEvent?: boolean;
  /** Go on although the open project's last changes could not be saved: they are gone then. Never a default. */
  discardUnsaved?: boolean;
}

export interface CoreOpenResult {
  success: boolean;
  projectId?: string;
  projectPath?: string;
  projectName?: string;
  kind?: 'core';
  readOnly?: boolean;
  notices?: CoreProjectNotice[];
  error?: string;
  errorCode?: string;
  /** Set on a failure after the outgoing project was closed: whether it was reopened (B2). */
  restored?: boolean;
  /** The changes of the project before that `discardUnsaved` gave up. */
  dropped?: UnsavedInMemory;
}

/** S-614: a close's result: `saved: false` + `message` when its commit did not land (never told as a clean save). */
export interface CoreCloseResult {
  success: boolean;
  error?: string;
  errorCode?: string;
  /** False when the close's commit did not land; true for a clean close; absent when not known. */
  saved?: boolean;
  /** The engine closed and named nothing that failed, as it does after a clean close. It says so in words when a save did not land, but this is no proof. */
  acknowledged?: true;
  /** The words told for an unsaved close (the same the toast and project_get_status `lastClose` carry). */
  message?: string;
  /** #233 item 10: the close's save warnings (present only when the core sent any). */
  warnings?: CoreSaveWarning[];
  /** The changes that `discardUnsaved` gave up. */
  dropped?: UnsavedInMemory;
}

/** S-614: the last close whose commit did not land (headless: project_get_status `lastClose`). */
export interface CoreLastClose {
  path: string;
  projectName: string;
  saved: false;
  refused: boolean;
  code: string | null;
  unsavedCount: number | null;
  failed: string | null;
  message: string;
  at: string;
}

/** S-614: the last unsaved close this run, or null. */
export function lastCoreProjectClose(): CoreLastClose | null {
  return readUnsavedClose();
}

export interface CoreSaveResult {
  bindingRevision?: string;
  success: boolean;
  /** S-614 (S-588 S2): the core refused the commit (`SAVE_WRITE_FAILED` + `refused: true`); `code` is A10's. */
  refused?: boolean;
  code?: string | null;
  projectId?: string;
  filePath?: string;
  nothingToSave?: boolean;
  error?: string;
  errorCode?: string;
  cancelled?: boolean;
  /** #233 item 10: the save point's warnings, as the core sent them (present only when any). */
  warnings?: CoreSaveWarning[];
  /** C-7 amendment 3: a Save As that took the name of an existing project (present only then). */
  replaced?: true;
  /** `SAVE_AS_SOUNDS_MISSING`: what the song needs and is gone. The same Save As with `leaveOut` saves without it. */
  missing?: LostFile[];
  /** A refusal that can pass by itself (a drive that is away, a file in use). */
  retryable?: true;
  /** A Save As made of the open song, what it left out, and the files older Undo steps miss (each present only then). */
  fromSession?: true;
  leftOut?: LostFile[];
  undoMissing?: string[];
}

/**
 * #233 item 10: a save point's warnings told once: each in the log, and one toast naming the slots (the core's own
 * words: which slot, and "play the scene for a moment, or save again"). Returned for the result (D-499: API and MCP
 * callers get them unchanged).
 */
function tellSaveWarnings(d: CoreProjectSessionDeps, warnings: CoreSaveWarning[] | undefined, op: string): { warnings?: CoreSaveWarning[] } {
  if (!warnings || warnings.length === 0) return {};
  for (const w of warnings) {
    d.warn(`[CoreProject] ${op}: ${w.code}${typeof w.slotId === 'string' ? ` (slot ${w.slotId})` : ''}: ${typeof w.message === 'string' ? w.message : ''}`);
  }
  const pending = warnings.filter((w) => w.code === 'SAVE_EDITS_PENDING');
  const words = warnings.map(saveWarningWords).join('\n');
  toastBanner(d, {
    severity: 'warning',
    title: pending.length > 0 ? `Plugin edits not saved (${pending.length === 1 ? '1 plugin' : `${pending.length} plugins`})` : 'Saved with warnings',
    message: words,
    sticky: true,
  });
  return { warnings };
}

/** A copy that was made of the open song says so once, with what it had to leave out. */
function tellCopyMadeOfOpenSong(d: CoreProjectSessionDeps, { fromSession, leftOut, undoMissing }: Pick<CoreSaveResult, 'fromSession' | 'leftOut' | 'undoMissing'>): Pick<CoreSaveResult, 'fromSession' | 'leftOut' | 'undoMissing'> {
  const made = { ...(fromSession ? { fromSession } : {}), ...(leftOut ? { leftOut } : {}), ...(undoMissing ? { undoMissing } : {}) };
  const words = copyMadeOfOpenSong(made);
  if (words !== null) toastBanner(d, { severity: leftOut || undoMissing ? 'warning' : 'info', title: 'Saved from the open song', message: words, sticky: true });
  return made;
}

/**
 * #233 item 10 follow-up: a save warning's slot named for people, from the held document: `plugin 2 on track "Bass"`
 * (or on a scene bus); null when the document is not held or does not name it.
 */
export function saveWarningSlotLabel(slotId: string): string | null {
  // Never throws: a malformed held document must not turn a save that succeeded into an error (it keeps the core's
  // words instead).
  try {
    return slotLabelIn(slotId);
  } catch (err) {
    console.warn(`[CoreProject] a save warning's slot could not be named: ${message(err)}`);
    return null;
  }
}

function slotLabelIn(slotId: string): string | null {
  // Lazily, as the other read-model reads here (core-document-runtime imports this module's state).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { activeCoreDocument } = require('./core-document-runtime') as typeof import('./core-document-runtime');
  const a = activeCoreDocument();
  if (!a) return null;
  for (const deck of a.doc.project.decks) {
    for (const scene of deck.scenes) {
      for (const t of scene.tracks) {
        const i = t.chain.findIndex((x) => x.id === slotId);
        if (i >= 0) return `plugin ${i + 1} on track "${t.name}"`;
      }
      for (const b of scene.buses) {
        const i = b.chain.findIndex((x) => x.id === slotId);
        if (i >= 0) return `plugin ${i + 1} on ${busPhrase(scene, b)} of scene "${scene.name}"`;
      }
    }
  }
  return null;
}

/** #233 item 10 follow-up: a warning's words for the toast: the core's, its slot id replaced by the slot's name. */
export function saveWarningWords(w: CoreSaveWarning): string {
  const said = typeof w.message === 'string' && w.message !== '' ? w.message : w.code;
  const label = typeof w.slotId === 'string' ? saveWarningSlotLabel(w.slotId) : null;
  return label && typeof w.slotId === 'string' ? said.replace(`plugin slot ${w.slotId}`, label) : said;
}

let configuredDeps: CoreProjectSessionDeps | null = null;
let eventsAttachedTo: CoreProjectClient | null = null;
let detachEvents: (() => void) | null = null;
/** S-614: the link-restored listener (re-reads `project.snapshot.refused` after a reconnect). */
let detachLink: (() => void) | null = null;
/** S-614: the project being closed (its name for a `commitRefused {ended: true}` that arrives after the state went). */
let lastClosedProject: { path: string; name: string } | null = null;
/**
 * S-614 (red team SHOULD): the newest `committed.generation` the session has seen for the open project (the open's,
 * then every `projectCommitted`). A snapshot read whose head is older than it was answered before a commit landed
 * (the reply rides the request socket, `projectCommitted` the event stream): its `refused` is stale and is ignored.
 */
let lastCommittedGeneration: number | null = null;
/** S-614: the engine link came back: the next snapshot head the read model reads is checked for `refused`. */
let refusalCheckDue = false;
/** S-614: the `commitRefused {ended: true}` already told (code|path|project path), so the close reply does not repeat it. */
let endedRefusalTold: string | null = null;
/** An open, new or save-as in flight (red team S7, N6). */
let transition: Promise<unknown> | null = null;
let lastCommitRefreshAt = 0;
let commitRefreshTimer: ReturnType<typeof setTimeout> | null = null;
let rebuiltThisRun = false;
/** Re-read S-G: set once the quit's core step starts; no open, rollback or reopen step runs after it. */
let quitting = false;
/** S-496 (D32 `busy`): the pending automatic reopen, and how many were made for the open package. */
let busyReopenTimer: ReturnType<typeof setTimeout> | null = null;
let busyReopens: { path: string; tries: number } | null = null;
/** Re-read NS3: moves at every user open / new / close / save-as and at every close; a retry of an older epoch is void. */
let busyEpoch = 0;
/** S-496 (D-354): the package whose conflict question is on screen (asked once per open). */
let conflictAskedFor: string | null = null;
/** N5: the identityUnavailable toast was shown this run. */
let identityUnavailableTold = false;
/** S-563: the engine notices told under {@link engineNoticesGeneration} (key -> when, ms), so each is told once. */
let engineNoticesTold = new Map<string, number>();
let engineNoticesGeneration = -1;
/** D-825: the engine notice kinds about its audio output (the device, its clock, the memory to keep samples ready). */
export const ENGINE_AUDIO_NOTICE_KINDS: ReadonlySet<string> = new Set(['deviceRefused', 'deviceLost', 'deviceDegraded', 'memlockLow']);
/** One audio notice as told this engine run, for headless reads (D-499: system_get_health). */
export interface EngineAudioNotice {
  kind: string;
  title: string;
  message: string;
  at: string;
}
/** D-825: the audio notices told under {@link engineNoticesGeneration}, in order. */
let engineAudioNotices: EngineAudioNotice[] = [];

/** D-825 (D-499): the current engine run's audio notices as told (empty once the engine restarted). */
export function currentEngineAudioNotices(): EngineAudioNotice[] {
  return coreEngineStartGeneration() === engineNoticesGeneration ? engineAudioNotices.map((n) => ({ ...n })) : [];
}
/**
 * S-533: playback notices (core-playback-notices.ts) the core sent while an open had no project adopted yet (between
 * the outgoing close and the incoming snapshot). The core sends each once, so they are applied at the adoption.
 */
let earlyPlaybackNotices: Array<Record<string, unknown>> = [];
/** S-761 (red team F1): the burst being gathered, for the project it arrived on. */
interface PendingPlaybackEvents {
  projectId: string;
  deps: CoreProjectSessionDeps;
  byKind: Map<string, { notices: CoreProjectNotice[]; count: number }>;
}
let pendingPlaybackEvents: PendingPlaybackEvents | null = null;
let pendingPlaybackTimer: ReturnType<typeof setTimeout> | null = null;
/** S-536: the windows one plugin host restart closed (`pluginEditorClosed {childDied}`), told in one toast. */
let childDiedPhrases: string[] = [];
let childDiedTimer: ReturnType<typeof setTimeout> | null = null;

function cancelChildDiedToast(): void {
  if (childDiedTimer) clearTimeout(childDiedTimer);
  childDiedTimer = null;
  childDiedPhrases = [];
}

/** Install the deps (tests a fake; the app builds the real ones lazily on first use). */
export function setCoreProjectSessionDeps(next: CoreProjectSessionDeps | null): void {
  detachEvents?.();
  detachEvents = null;
  detachLink?.();
  detachLink = null;
  setCoreSessionListening(false);
  eventsAttachedTo = null;
  configuredDeps = next;
}

function deps(): CoreProjectSessionDeps {
  if (!configuredDeps) configuredDeps = defaultCoreProjectSessionDeps();
  return configuredDeps;
}

/** Test seam: forget the open project and the deps. */
export function _resetCoreProjectSessionForTests(): void {
  setCoreProjectSessionDeps(null);
  setCurrentCoreProject(null);
  transition = null;
  lastCommitRefreshAt = 0;
  if (commitRefreshTimer) clearTimeout(commitRefreshTimer);
  commitRefreshTimer = null;
  rebuiltThisRun = false;
  quitting = false;
  setCoreProjectOpening(false);
  cancelBusyReopen();
  busyReopens = null;
  conflictAskedFor = null;
  identityUnavailableTold = false;
  engineNoticesTold = new Map();
  engineNoticesGeneration = -1;
  engineAudioNotices = [];
  takeHeldEngineNotices();
  earlyPlaybackNotices = [];
  dropPendingPlaybackEvents();
  cancelChildDiedToast();
  setCoreIdentityUnavailable(null);
  resetCloseStatus();
  lastClosedProject = null;
  endedRefusalTold = null;
  refusalCheckDue = false;
  lastCommittedGeneration = null;
}

/** Re-read S-G: the app is quitting. Every later establish / rollback step stops instead of starting an engine. */
export function beginCoreQuit(): void {
  quitting = true;
}

class QuitAbort extends Error {
  constructor(step: string) {
    super(`The app is quitting (stopped before: ${step}).`);
    this.name = 'QuitAbort';
  }
}

function checkNotQuitting(step: string): void {
  if (quitting) throw new QuitAbort(step);
}

/** True while a core open, new or save-as runs (the quit then takes the core path; red team N6). */
export function isCoreTransitionInFlight(): boolean {
  return transition !== null;
}

function track<T>(p: Promise<T>): Promise<T> {
  transition = p;
  const clear = (): void => {
    if (transition === p) transition = null;
  };
  p.then(clear, clear);
  return p;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The desktop-to-cloud document id of a core project: `project.id` from the snapshot (D-350, doc 12 §8.2). Never the
 * legacy `document_id || project.id` fallback and never a path-derived key (S2 round 3's interim key is gone with the
 * D-347 ask it stood in for). A copy that the core re-identifies gets a fresh id, so it never joins the original's
 * cloud lineage; until its identity is `ok` it is not pushed at all (core-identity.ts).
 */
export function effectiveDocumentId(cur: Pick<CoreProjectState, 'uuid'>): string {
  return cur.uuid;
}

/**
 * The words for a Save As that could not replace an existing project (ADR 0006 C-7 amendment 3), or null for any
 * other refusal. Each says what happened to the project that was at the name: nothing is ever half-replaced.
 */
export function saveAsReplaceRefusalMessage(code: string, details: unknown): string | null {
  const d = details !== null && typeof details === 'object' ? (details as Record<string, unknown>) : {};
  switch (code) {
    case 'SAVE_AS_TARGET_OPEN':
      // The core's two reasons (save_as.rs): the open project itself, or a project whose lock another process holds.
      if (typeof d.why === 'string' && d.why.includes('the open project itself')) {
        return 'That is the project you have open now. Use Save to save it, or choose another name for the copy.';
      }
      return 'That project is open in another window or app, so it was not replaced. Close it there first, or choose another name.';
    case 'SAVE_AS_REPLACE_UNSUPPORTED':
      return "A project can't be replaced safely on this disk or system yet, so nothing was changed. Choose another name.";
    case 'PROJECT_FILESYSTEM':
      return `This disk${typeof d.fstype === 'string' && d.fstype !== '' ? ` (${d.fstype})` : ''} can't hold a project you work on, so nothing was saved there. Save to a disk formatted for this computer (APFS on a Mac), and copy the project to this one afterwards.`;
    case 'SAVE_AS_NOT_OPENED':
      if (d.restored === true) return 'The copy could not be opened, so the project that was there was put back as it was. Nothing was replaced; this project is still the open one.';
      if (d.replaced === true) {
        const left = typeof d.leftover === 'string' && d.leftover !== '' ? ` The project it replaced is kept in the folder ${d.leftover}.` : '';
        return `The copy is saved under that name but could not be opened, and this project is still the open one.${left}`;
      }
      return null;
    default:
      return null;
  }
}

const SYSTEMS_CLOUD: Partial<Record<NodeJS.Platform, string>> = { win32: 'OneDrive', linux: 'OneDrive, Nextcloud' };

export function describeOpenFailure(code: string, error: string): string {
  switch (code) {
    case 'PROJECT_LOCKED':
      return `This project is open somewhere else (another ${APP_DISPLAY_NAME} window or machine).`;
    case 'PROJECT_CLOUD_SYNCED':
      return `This project is in a cloud-synced folder (${SYSTEMS_CLOUD[process.platform] ?? 'iCloud Drive'}, Dropbox). Move it to a folder that is only on this computer to work on it, for example ${defaultCoreProjectsFolder()}.`;
    case 'NOT_A_PACKAGE':
      return `That is not a .${SASPROJECT_EXTENSION} project folder.`;
    case 'PATH_REFUSED':
      return 'The engine refused to open a project at that location.';
    case 'METHOD_NOT_FOUND':
      return 'The running engine cannot open .sasproject projects.';
    // S-747 (core S-743): a database file where audio is expected (the core reads 16 bytes; never retryable).
    // Unreachable today: no core open path answers this code (S-743 refuses it on import and file loads only).
    // Kept so a future open-side refusal is worded rather than shown raw.
    case DATABASE_FILE_REFUSED:
      return DATABASE_FILE_REFUSED_MESSAGE;
    // The engine's own words name a code and a place in the file; the log keeps those.
    case 'PROJECT_INVALID':
    case 'BLOB_MISSING':
    case 'BLOB_CORRUPT':
    case 'BLOB_PATH_INVALID': {
      const file = /"path":\s*"((?:[^"\\]|\\.)*)"/.exec(error)?.[1];
      return `This project is damaged${file ? `: its file ${file} is missing or cannot be read` : ' and cannot be read'}. Nothing in it was changed.`;
    }
    case 'PROJECT_SCHEMA_UNSUPPORTED':
    case 'PROJECT_FORMAT_UNSUPPORTED':
      return `This version of ${APP_DISPLAY_NAME} cannot read this project. If a newer version saved it, update the app and open it again.`;
    default:
      return error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Preflight (B2): nothing closes until these pass
// ---------------------------------------------------------------------------------------------------------------

/** Refusals of an open that changed nothing and may be over in a moment: the same project can be asked for again. */
const MAY_WORK_LATER: ReadonlySet<string> = new Set(['FILE_HELD', 'FILE_UNREADABLE', 'PROJECT_LOCKED', 'ENGINE_BUSY']);
export const openMayWorkLater = (errorCode: string | undefined): boolean => errorCode !== undefined && MAY_WORK_LATER.has(errorCode);

/**
 * A file of a project that is there but cannot be read now. That is no damage, and never a reason to take an older one.
 * Null: it is not there, or it was read and its content is wrong. `lasts`: what helps when trying again does not;
 * not for a held file, which Windows does not let anybody move. `waited`: it has been so for two seconds. Windows also
 * says "no access" of a file that is just being deleted or looked through; what lasts is a right that is missing.
 */
function cannotBeRead(what: string, err: unknown, waited: boolean, lasts = ''): PreflightResult | null {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (!code || code === 'ENOENT' || code === 'ENOTDIR') return null;
  const refused = code === 'EACCES' || code === 'EPERM';
  if (code === 'EBUSY' || code === 'ETXTBSY' || (refused && !waited && process.platform === 'win32')) {
    return { ok: false, errorCode: 'FILE_HELD', error: `Another program is using ${what}. Nothing was changed. Close the other program, a sync or backup program for example, or restart the computer. Then try again.` };
  }
  const why = refused ? 'this account is not allowed to read it' : `its drive or network folder does not answer (${code})`;
  return { ok: false, errorCode: 'FILE_UNREADABLE', error: `${what[0]!.toUpperCase()}${what.slice(1)} could not be read: ${why}. Nothing was changed. ${refused ? 'Give yourself the right to read it, then try again.' : `Try again when it answers.${lasts}`}` };
}

/** Another program often holds a file for less than a second. The engine waits about two seconds for one, and so does this. */
async function preflightOpenTargetWaiting(packagePath: string, home: string): Promise<PreflightResult> {
  let target = preflightOpenTarget(packagePath, home);
  for (const ms of [100, 200, 400, 600, 700]) {
    if (target.ok || target.errorCode !== 'FILE_HELD') break;
    await new Promise((resolve) => setTimeout(resolve, ms));
    target = preflightOpenTarget(packagePath, home);
  }
  if (!target.ok && target.errorCode === 'FILE_HELD') target = preflightOpenTarget(packagePath, home, true);
  return target;
}

export type PreflightResult = { ok: true } | { ok: false; errorCode: string; error: string };

/**
 * Linux has no service of its own that tells. A folder called Dropbox, and what a sync program leaves at the top of its
 * folder, are the engine's rules (`cloud.rs`), which also hold where the folder was moved to another disk. The programs
 * for OneDrive leave nothing, and use `~/OneDrive`. The home and the folders above it are not looked into.
 */
function syncedOnLinux(p: string, home: string): string | null {
  const names = p.split(path.sep);
  if (names.some((name) => name.toLowerCase() === 'dropbox')) return 'Dropbox';
  const [first = ''] = p.startsWith(home + path.sep) ? p.slice(home.length + 1).split(path.sep) : [];
  if (first === 'OneDrive' || first.startsWith('OneDrive - ')) return 'OneDrive';
  for (let dir = p; home !== dir && !home.startsWith(dir === path.sep ? dir : dir + path.sep); dir = path.dirname(dir)) {
    let inside: string[];
    try {
      inside = fs.readdirSync(dir);
    } catch {
      continue; // Not there yet, or not ours to read: the engine has the last word.
    }
    if (inside.includes('.dropbox')) return 'Dropbox';
    if (inside.includes('.stfolder')) return 'Syncthing';
    if (inside.includes('.sync') && fs.existsSync(path.join(dir, '.sync', 'IgnoreList'))) return 'Resilio Sync';
    if (inside.some((name) => /^\._?sync_.*\.db$/.test(name))) return 'Nextcloud or ownCloud';
  }
  return null;
}

/**
 * Why a path is in a cloud-synced folder, or null. Cheap and conservative, by path only: iCloud Drive and the File
 * Provider folders (`~/Library/Mobile Documents`, `~/Library/CloudStorage`), and `~/Desktop` / `~/Documents` when
 * iCloud "Desktop & Documents" is on (its `com~apple~CloudDocs/Desktop|Documents` folders exist). On Windows the
 * folders that OneDrive names in the environment: it may hold Documents and Desktop unasked. On Linux see
 * `syncedOnLinux`. The core makes the full check (`writer.rs`), and its refusal after the close is rolled back.
 */
export function cloudSyncedReason(packagePath: string, home: string): string | null {
  const p = canonicalPackagePath(packagePath);
  const h = canonicalPackagePath(home);
  const under = (dir: string): boolean => p === dir || p.startsWith(dir + path.sep);
  if (process.platform === 'win32') {
    const lower = p.toLowerCase();
    for (const key of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
      const dir = process.env[key];
      if (!dir) continue;
      const root = canonicalPackagePath(dir).toLowerCase();
      if (lower === root || lower.startsWith(root + path.sep)) return 'OneDrive';
    }
  }
  const synced = process.platform === 'linux' ? syncedOnLinux(p, h) : null;
  if (synced) return synced;
  const mobile = path.join(h, 'Library', 'Mobile Documents');
  if (under(mobile)) return 'iCloud Drive';
  if (under(path.join(h, 'Library', 'CloudStorage'))) return 'a cloud storage folder';
  for (const name of ['Desktop', 'Documents']) {
    if (under(path.join(h, name)) && fs.existsSync(path.join(mobile, 'com~apple~CloudDocs', name))) {
      return `iCloud Desktop & Documents (${name})`;
    }
  }
  return null;
}

/** The target of an open: a `.sasproject` folder (the extension in any ASCII case) with a readable manifest, not cloud-synced. */
export function preflightOpenTarget(packagePath: string, home: string, waited = false): PreflightResult {
  if (!isSasprojectPath(packagePath)) return { ok: false, errorCode: 'NOT_A_PACKAGE', error: describeOpenFailure('NOT_A_PACKAGE', '') };
  const cloud = cloudSyncedReason(packagePath, home);
  if (cloud) return { ok: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: `${describeOpenFailure('PROJECT_CLOUD_SYNCED', '')} (${cloud})` };
  let st: fs.Stats;
  try {
    st = fs.statSync(packagePath);
  } catch (err) {
    return cannotBeRead('the project folder', err, waited) ?? { ok: false, errorCode: 'PROJECT_NOT_FOUND', error: 'That project folder does not exist (it may have been moved or deleted).' };
  }
  if (!st.isDirectory()) return { ok: false, errorCode: 'NOT_A_PACKAGE', error: describeOpenFailure('NOT_A_PACKAGE', '') };
  let manifest: unknown;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(packagePath, 'manifest.json'), 'utf8')) as unknown;
  } catch (err) {
    const held = cannotBeRead('the project\'s file manifest.json', err, waited, " If it stays like this, move that file out of the project's folder and keep it: the project then opens with its save before.");
    if (held) return held;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(packagePath, 'manifest.prev.json'), 'utf8')) as unknown;
    } catch (older) {
      return cannotBeRead('the project\'s file manifest.prev.json', older, waited) ?? { ok: false, errorCode: 'NOT_A_PACKAGE', error: 'That folder has no readable project manifest.' };
    }
  }
  const schema = typeof manifest === 'object' && manifest !== null ? (manifest as { schema?: unknown }).schema : undefined;
  // A newer major still opens (read-only, `schemaNewer`): only the family is checked here.
  if (typeof schema !== 'string' || !schema.startsWith('sas-project/')) {
    return { ok: false, errorCode: 'NOT_A_PACKAGE', error: `That folder is not a ${APP_DISPLAY_NAME} project.` };
  }
  return { ok: true };
}

/** Names a folder that works: where OneDrive holds Music and Documents, every folder that Explorer calls so is a synced one. */
function cloudCreateRefusal(cloud: string): string {
  return `New projects can't be made in a cloud-synced folder (${cloud}). Choose a folder that is only on this computer, for example ${defaultCoreProjectsFolder()}.`;
}

/** The same for Save As. One file can lie there: a service moves it as a whole. */
function cloudSaveRefusal(cloud: string | null): string {
  return `Nothing was saved: a project can't be kept in a cloud-synced folder${cloud ? ` (${cloud})` : ''}. Choose a folder that is only on this computer, for example ${defaultCoreProjectsFolder()}. To put the project in the cloud, use Export as One File: that file can go in any folder.`;
}

/** The target of a New: a free `.sasproject` name in a folder that exists, not cloud-synced. */
export function preflightCreateTarget(packagePath: string, home: string): PreflightResult {
  if (!isSasprojectPath(packagePath)) return { ok: false, errorCode: 'NOT_A_PACKAGE', error: describeOpenFailure('NOT_A_PACKAGE', '') };
  const cloud = cloudSyncedReason(packagePath, home);
  if (cloud) return { ok: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: cloudCreateRefusal(cloud) };
  const inside = insideStudioRefusal(packagePath, 'A project');
  if (inside) return { ok: false, errorCode: 'PROJECT_FOLDER', error: inside };
  if (fs.existsSync(packagePath)) return { ok: false, errorCode: 'PROJECT_EXISTS', error: 'A project with that name already exists there.' };
  if (!fs.existsSync(path.dirname(packagePath))) return { ok: false, errorCode: 'PROJECT_FOLDER', error: `The folder ${path.dirname(packagePath)} does not exist.` };
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------------------------

function keepNotices(prev: readonly CoreProjectNotice[], add: readonly CoreProjectNotice[]): CoreProjectNotice[] {
  const all = [...prev, ...add].filter((n, i, list) => n.kind !== 'audioOverBudget' || !list.slice(i + 1).some((later) => later.kind === n.kind)); // a state, not an event: its last word
  return all.length > MAX_KEPT_NOTICES ? all.slice(all.length - MAX_KEPT_NOTICES) : all;
}

/**
 * When each save of a package was made, by its number, as its manifests say it now: read before the open. An engine that
 * goes back to the save before writes it again at once, under a new number and with the time of the open; that number is
 * not among these, and the save it was made from is the one before. Never throws.
 */
function savesOf(packagePath: string): (generation: number) => string | null {
  const [last, before] = ['manifest.json', 'manifest.prev.json'].map((name) => {
    try {
      const { generation, savedAt } = JSON.parse(fs.readFileSync(path.join(packagePath, name), 'utf8')) as { generation?: unknown; savedAt?: unknown };
      return typeof savedAt === 'string' ? { generation, savedAt } : null;
    } catch {
      return null; // the damaged one, or none: the other may be it
    }
  });
  return (generation) => [last, before].find((save) => save?.generation === generation)?.savedAt ?? before?.savedAt ?? null;
}

/** One place on the page for "can't be saved" and "saved now": the later one replaces the earlier. */
const WRITE_TOAST = 'project-write';

function toastBanner(d: CoreProjectSessionDeps, b: Omit<CoreProjectBanner, 'severity'> & { severity: CoreProjectBanner['severity'] | 'success' }, key?: string): void {
  // S-572: told in the log too (a toast leaves no trace there; Steve's trial-5 log showed the notice, not the telling).
  console.log(`[CoreProject] told (${b.severity}): ${b.title}: ${b.message}`);
  d.toast({ ...(key ? { key } : {}), type: b.severity, title: b.title, message: b.message, duration: b.untilClosed ? 0 : b.sticky ? 15000 : 6000, ...(b.folder ? { action: { label: SYSTEM_WORDS.reveal, id: 'show-folder', path: b.folder } } : b.saveAs ? { action: { label: 'Save As…', id: 'save-as' } } : {}) });
}

/** S-516: the package's set-aside edits (null: none, or no reader). Never throws. */
function readSetAsideOf(d: CoreProjectSessionDeps, packagePath: string): CoreSetAsideSummary | null {
  try {
    return d.readSetAside?.(packagePath) ?? null;
  } catch (err) {
    d.warn(`[CoreProject] the set-aside edits could not be counted: ${message(err)}`);
    return null;
  }
}

/** The core's `projectNotice` / `projectCommitted` subscriber, attached once per client on the first core open. */
function attachEvents(d: CoreProjectSessionDeps): void {
  // S-563: the engine notices heard before the session listened (the launch handshake's, the forwarder's).
  drainHeldEngineNotices(d);
  if (eventsAttachedTo === d.client) return;
  detachEvents?.();
  eventsAttachedTo = d.client;
  setCoreSessionListening(true);
  detachEvents = d.client.onEvent((name, params) => {
    if (name === 'projectNotice') onProjectNotice(d, params);
    else if (name === 'projectCommitted') {
      noteCommittedGeneration(params.generation);
      onProjectCommitted(d);
    }
    else if (EDITOR_EVENT_NAMES.has(name)) onEditorEvent(d, name, params);
    // S-496: side-write durability (event.sideFileChanged) and the other app-data events.
    coreAppDataOnEvent(name, params);
    // S-652: another writer's goal-ledger lines (the open fold reads them before its next use).
    coreGoalsOnEvent(name, params);
    // The read model takes every event, the open window's too (it buffers them until the open's snapshot is held,
    // red team S1c); after the session's own handling.
    d.document?.onEvent(name, params);
  });
  // S-614 (S-588 Q3): `commitRefused` is one-shot; after a reconnect the snapshot's `refused` restores the banner.
  // With a read model, its own resync read is the one used (no second read); without one, the session reads the head.
  detachLink?.();
  const unLink = d.client.onLinkRestored
    ? d.client.onLinkRestored(() => {
        if (d.document) refusalCheckDue = true;
        else void restoreRefusalFromSnapshot(d);
      })
    : null;
  const unHeads = d.document?.observeSnapshotHeads
    ? d.document.observeSnapshotHeads((head) => {
        applySnapshotPlayback(d, head);
        if (!refusalCheckDue) return;
        // A stale read (answered before a commit already heard) leaves the check due for the next read.
        refusalCheckDue = !applySnapshotRefusal(d, head);
      })
    : null;
  detachLink = (): void => {
    unLink?.();
    unHeads?.();
  };
}

/** S-614: `{kind: "commitRefused", ...}` rebuilt from `project.snapshot.refused` (`restored: true`). */
function refusalNotice(r: CoreRefusal): CoreProjectNotice {
  return { kind: 'commitRefused', op: 'commit', code: r.code, path: r.path, why: r.why, generation: r.generation, restored: true };
}

/**
 * S-614: whether the held notices already tell this refusal: a `commitRefused`, or the open's own refused notice of the
 * same code and path (`checkpointDeferred` landed false: the snapshot's `refused` comes from it, S-621 CC3).
 */
function refusalTold(notices: readonly CoreProjectNotice[], r: CoreRefusal): boolean {
  return notices.some(
    (n) =>
      n.kind === 'commitRefused' ||
      (n.kind === 'checkpointDeferred' && n.landed !== true && n.code === r.code && (n.path ?? '') === r.path)
  );
}

/**
 * S-614 (S-588 Q3): after the engine link comes back, re-read the snapshot: a refusal in force that the app no longer
 * shows is restored (and told once), one that ended while the link was down is cleared. Never throws.
 */
async function restoreRefusalFromSnapshot(d: CoreProjectSessionDeps): Promise<void> {
  const before = getCurrentCoreProject();
  if (!before) return;
  let head: CoreCallResult<CoreSnapshotHead>;
  try {
    head = await d.client.snapshotHead();
  } catch (err) {
    d.warn(`[CoreProject] the snapshot after a reconnect could not be read: ${message(err)}`);
    return;
  }
  if (!head.ok || getCurrentCoreProject()?.id !== before.id) return;
  applySnapshotPlayback(d, head.data);
  applySnapshotRefusal(d, head.data);
}

/** S-823: recover the authoritative set on adoption and every same-project snapshot/resync. */
function applySnapshotPlayback(d: CoreProjectSessionDeps, head: CoreSnapshotHead): void {
  const cur = getCurrentCoreProject();
  if (!cur || cur.uuid !== head.project.id || snapshotIsStale(head)) return;
  if (cur.openEpoch !== undefined && head.openEpoch !== undefined && cur.openEpoch !== head.openEpoch) return;
  if (head.clipsUnheard === undefined) return;
  onProjectNotice(d, { kind: 'clipsUnheard', items: head.clipsUnheard });
}

/**
 * S-614: a head answered before a commit the session has already heard of (its generation, or its refusal's last good
 * generation, is below the newest seen). Equal is current: a refusal names the last good generation, which is the one
 * the session saw last.
 */
function snapshotIsStale(head: CoreSnapshotHead): boolean {
  if (lastCommittedGeneration === null) return false;
  if (head.committed.generation < lastCommittedGeneration) return true;
  const g = head.refused?.generation;
  return typeof g === 'number' && g < lastCommittedGeneration;
}

/** S-614: note a commit generation (never moves back). */
function noteCommittedGeneration(g: unknown): void {
  if (typeof g === 'number' && Number.isFinite(g) && (lastCommittedGeneration === null || g > lastCommittedGeneration)) lastCommittedGeneration = g;
}

/**
 * S-614: a snapshot head read after a reconnect: restore a refusal the app no longer shows, or clear an ended one.
 * False when the head was stale (nothing applied).
 */
function applySnapshotRefusal(d: CoreProjectSessionDeps, head: CoreSnapshotHead): boolean {
  const cur = getCurrentCoreProject();
  if (!cur) return true;
  if (snapshotIsStale(head)) {
    d.log(`[CoreProject] a snapshot from before commit generation ${String(lastCommittedGeneration)} was ignored for the refusal state`);
    return false;
  }
  const r = head.refused;
  if (r && !refusalTold(cur.notices, r)) {
    const n = refusalNotice(r);
    updateCurrentCoreProject({ notices: keepNotices(cur.notices, [n]) });
    const b = noticeBanner(n);
    if (b) toastBanner(d, b);
  } else if (!r && cur.notices.some((n) => COMMIT_CLEARED_NOTICE_KINDS.has(n.kind))) {
    updateCurrentCoreProject({ notices: cur.notices.filter((n) => !COMMIT_CLEARED_NOTICE_KINDS.has(n.kind)) });
  }
  return true;
}

/**
 * S-614 (S-588 S8): `commitRefused {ended: true}`: the commit of a project that has closed (or is closing) was
 * refused. It names the closed project, is never kept on the open one, and is told once: a close whose reply says the
 * same (saved: false, refused) tells it there instead.
 */
function onEndedRefusal(d: CoreProjectSessionDeps, n: CoreProjectNotice): void {
  const cur = getCurrentCoreProject();
  const closing = isCoreProjectClosing() && cur !== null;
  const project = closing && cur ? { path: cur.path, name: cur.name } : lastClosedProject;
  const key = `${String(n.code)}|${String(n.path ?? '')}|${project?.path ?? ''}`;
  if (closing) {
    // The close's reply carries the same refusal (saved: false): told there, with the edit count.
    endedRefusalTold = null;
    d.log(`[CoreProject] notice commitRefused (ended) for ${project?.path ?? '?'}: ${String(n.code)}; told with the close`);
    return;
  }
  if (endedRefusalTold === key) {
    d.log(`[CoreProject] notice commitRefused (ended) for ${project?.path ?? '?'}: ${String(n.code)}; already told`);
    return;
  }
  endedRefusalTold = key;
  const named: CoreProjectNotice = { ...n, projectName: project?.name ?? '' };
  if (project) {
    rememberUnsavedClose({
      path: project.path,
      projectName: project.name,
      saved: false,
      refused: true,
      code: typeof n.code === 'string' ? n.code : null,
      unsavedCount: typeof n.unsavedCount === 'number' ? n.unsavedCount : null,
      failed: null,
      message: noticeBanner(named)?.message ?? '',
      at: d.now().toISOString(),
    });
  }
  const b = noticeBanner(named);
  if (b) toastBanner(d, b);
}

function onProjectNotice(d: CoreProjectSessionDeps, params: Record<string, unknown>): void {
  // S-496 (D32 as built): sent at the core's first request, with or without a project: engine-wide.
  if (params.kind === 'identityUnavailable') {
    const why = typeof params.why === 'string' && params.why !== '' ? params.why : 'no project registry';
    if (coreIdentityUnavailable() === null) setCoreIdentityUnavailable(why);
    if (!identityUnavailableTold) {
      identityUnavailableTold = true;
      const banner = noticeBanner({ kind: 'identityUnavailable', why });
      if (banner) toastBanner(d, banner);
    }
    return;
  }
  if (params.kind === SAVE_AS_PROGRESS) return; // for the window that waits, never a notice of the project
  if (typeof params.kind === 'string') {
    const n: CoreProjectNotice = { ...params, kind: params.kind };
    // S-563: a kind ruled informational: one log line, no banner (kept in the project's notice history).
    if (Object.prototype.hasOwnProperty.call(INFORMATIONAL_NOTICE_REASONS, n.kind)) {
      d.log(`[CoreProject] notice ${n.kind} (informational: ${INFORMATIONAL_NOTICE_REASONS[n.kind]})`);
      const held = getCurrentCoreProject();
      if (held) updateCurrentCoreProject({ notices: keepNotices(held.notices, [n]) });
      return;
    }
    // S-563: the engine's own notices (device, descriptors, memory, recording recovery): with or without a project.
    if (isEngineNotice(n)) {
      drainHeldEngineNotices(d);
      tellEngineNotice(d, n);
      return;
    }
    if (n.kind === 'commitRefused' && n.ended === true) {
      onEndedRefusal(d, n);
      return;
    }
    if (n.kind === 'compileFailed' || n.kind === 'publishFailed') {
      d.warn(`[CoreProject] ${n.kind} ${typeof n.errorCode === 'string' ? n.errorCode : '?'}: ${typeof n.why === 'string' ? n.why : ''}`);
    }
  }
  const cur = getCurrentCoreProject();
  if (params.kind === 'writeResumed') {
    if (cur) onWriteResumed(d, cur);
    return;
  }
  // S-533: a playback notice of the project being opened (the core sends it once, after the open's reply): kept for
  // the adoption.
  // S-761 (red team F4): never a one-off event (it may be the outgoing document's: a bus edit dropped there).
  if (!cur && isCoreProjectOpening() && typeof params.kind === 'string' && PLAYBACK_NOTICE_KINDS.has(params.kind) && !PLAYBACK_EVENT_KINDS.has(params.kind)) {
    earlyPlaybackNotices.push(params);
    return;
  }
  // The open's own notices arrive as events before the reply too; the reply's copy is the one kept, so events with no
  // project adopted yet are dropped here.
  if (!cur || typeof params.kind !== 'string') return;
  if (params.kind === 'savedAs') return; // the Save As reply is handled by saveCoreProjectAs
  const sceneNameOf = (id: string): string | null => d.sceneName?.(id) ?? null;
  // S-860c: `stemPluginUnavailable` names its track (or scene) and plugins from the held document.
  const named = withConvertedSceneNames({ ...params, kind: params.kind }, sceneNameOf);
  const notice = named.kind === 'stemPluginUnavailable' ? withStemPluginNames(named, heldNoticeNames(d), sceneNameOf) : named;
  // S-761 (red team F1): a one-off playback event is gathered into its burst, never kept among the notices.
  if (PLAYBACK_EVENT_KINDS.has(notice.kind)) {
    queuePlaybackEvent(d, cur.id, notice);
    return;
  }
  // S-614 (S-621 CC3): `checkpointDeferred {landed: true}` supersedes the open's `{landed: false}` (the skips are final).
  const held = notice.kind === 'checkpointDeferred' && notice.landed === true ? cur.notices.filter((x) => x.kind !== 'checkpointDeferred') : cur.notices;
  const patch: Partial<CoreProjectState> = { notices: keepNotices(held, [notice]) };
  // S-533 (+ S-530): a plugin bypassed or silent, sampler zones silent live: held until resolved, told once per change.
  const playback = applyPlaybackNotice(cur.playbackIssues ?? [], notice, heldNoticeNames(d));
  if (playback) {
    patch.playbackIssues = playback.issues;
    updateCurrentCoreProject(patch);
    if (playback.toast) toastBanner(d, playback.toast);
    return;
  }
  // S-516: a set-aside tail went to trash/ (N-c R1: a checkpoint's placeholders are re-announced): re-read the count.
  if (notice.kind === 'setAside' || notice.kind === 'audioSourceMissing' || notice.kind === 'trashLarge') patch.setAside = readSetAsideOf(d, cur.path);
  if (notice.kind === 'writeFailed') {
    enginesEndedAtFailure = enginesEnded();
    patch.readOnly = true;
    patch.readOnlyWhy = typeof notice.why === 'string' ? `a write failed: ${notice.why}` : 'a write failed';
  }
  // S-496 (§8.3): a copy re-identified after the open was adopted: handled like savedAs (a fresh documentId).
  const reidentified = notice.kind === 'reidentified' && typeof notice.projectId === 'string' && notice.projectId !== cur.uuid;
  if (reidentified) {
    patch.uuid = notice.projectId as string;
    // N6: a re-identified copy holds its id alone: the identity block says `ok` (the next snapshot confirms it).
    patch.identity = { state: 'ok', why: null, copiedFrom: typeof notice.copiedFrom === 'string' ? notice.copiedFrom : cur.uuid, retryable: false, otherPath: null, errno: null };
    freshDocumentId(d, notice.projectId as string, cur.path, { uuid: patch.identity.copiedFrom ?? cur.uuid, folder: cur.path });
  }
  updateCurrentCoreProject(patch);
  if (reidentified) {
    try {
      d.library().refreshFromPackage(cur.path, { onlyIfPresent: true });
    } catch (err) {
      d.warn(`[CoreProject] library index refresh after a re-identification failed: ${message(err)}`);
    }
  }
  const tell = (told: CoreProjectNotice): void => {
    const banner = noticeBanner(told);
    if (banner) toastBanner(d, banner, told.kind === 'writeFailed' || told.kind === 'commitRefused' ? WRITE_TOAST : undefined);
  };
  if (notice.kind !== 'writeFailed' || !mayBeDriveGoneText(notice.why, process.platform)) return tell(notice);
  void projectFolderAway(cur.path).then((away) => {
    const now = getCurrentCoreProject();
    if (now?.id !== cur.id || !now.notices.includes(notice)) return; // saved after all, or another project
    const told = away ? { ...notice, driveGone: true } : notice;
    if (away) updateCurrentCoreProject({ notices: now.notices.map((n) => (n === notice ? told : n)) });
    tell(told);
  });
}

/** The engine could write again, and everything that was not saved is: the project is as before the failure. */
function onWriteResumed(d: CoreProjectSessionDeps, cur: CoreProjectState): void {
  if (!isWriteFailedReadOnly(cur.mode, cur.readOnlyWhy)) return;
  updateCurrentCoreProject({ readOnly: false, readOnlyWhy: null, notices: cur.notices.filter(({ kind }) => kind !== 'writeFailed') });
  tellSavedNow(d, cur.name);
  tellCoreWriteResumed();
}

/** Takes the place of the notice that the project was not saved. */
function tellSavedNow(d: CoreProjectSessionDeps, name: string): void {
  toastBanner(d, { severity: 'success', title: 'Saved now', message: `"${name}" can be saved again, and every change is.`, sticky: false }, WRITE_TOAST);
}

/**
 * S-761 (red team F1): gather one-off playback events into a burst (the core publishes up to 64 `busFxEditDropped` at
 * the end of one turn): told once per kind when the burst ends ({@link PLAYBACK_EVENT_BURST_MS} after its first).
 */
function queuePlaybackEvent(d: CoreProjectSessionDeps, projectId: string, n: CoreProjectNotice): void {
  if (!pendingPlaybackEvents || pendingPlaybackEvents.projectId !== projectId) {
    dropPendingPlaybackEvents();
    pendingPlaybackEvents = { projectId, deps: d, byKind: new Map() };
  }
  const slot = pendingPlaybackEvents.byKind.get(n.kind) ?? { notices: [], count: 0 };
  slot.count += 1;
  if (slot.notices.length < MAX_BURST_EVENTS) slot.notices.push(n);
  pendingPlaybackEvents.byKind.set(n.kind, slot);
  if (!pendingPlaybackTimer) {
    pendingPlaybackTimer = setTimeout(flushCorePlaybackEvents, PLAYBACK_EVENT_BURST_MS);
    pendingPlaybackTimer.unref?.();
  }
}

/** When each kind was last told, and for which project. */
const playbackEventsTold = new Map<string, { projectId: string; at: number }>();

function dropPendingPlaybackEvents(): void {
  if (pendingPlaybackTimer) clearTimeout(pendingPlaybackTimer);
  pendingPlaybackTimer = null;
  pendingPlaybackEvents = null;
}

/**
 * S-761: tell the gathered burst: one toast per kind, kept as the kind's last event (project_get_status
 * `playbackEvents`), unless the kind was told a moment ago. Dropped when the project it arrived on is no longer the open one. Exported for tests.
 */
export function flushCorePlaybackEvents(): void {
  const p = pendingPlaybackEvents;
  dropPendingPlaybackEvents();
  if (!p) return;
  const cur = getCurrentCoreProject();
  if (!cur || cur.id !== p.projectId) return;
  const names = heldNoticeNames(p.deps);
  let events = [...(cur.playbackEvents ?? [])];
  const told: CoreProjectBanner[] = [];
  for (const [kind, { notices, count }] of p.byKind) {
    const banner = playbackEventsBanner(kind, notices, names, count);
    if (!banner) continue;
    const now = p.deps.now();
    const before = playbackEventsTold.get(kind);
    const quiet = before?.projectId === p.projectId && Math.abs(now.getTime() - before.at) < PLAYBACK_EVENT_QUIET_MS;
    const counted = quiet ? (events.find((e) => e.kind === kind)?.count ?? 0) : 0;
    events = [...events.filter((e) => e.kind !== kind), { kind, count: counted + count, banner, last: notices[notices.length - 1], at: now.toISOString() }];
    if (quiet) continue;
    playbackEventsTold.set(kind, { projectId: p.projectId, at: now.getTime() });
    told.push(banner);
  }
  updateCurrentCoreProject({ playbackEvents: events });
  for (const b of told) toastBanner(p.deps, b);
}

/** S-563: tell the held engine notices (each once: {@link tellEngineNotice} dedupes). */
function drainHeldEngineNotices(d: CoreProjectSessionDeps): void {
  for (const n of takeHeldEngineNotices()) {
    // Red team (2): a held copy of one already told under its key this generation is never told again (no cooldown).
    if (isEngineNotice(n)) tellEngineNotice(d, n, { heldCopy: true });
  }
}

/**
 * S-563: one engine notice, told once per engine run per key (core-playback-notices.ts `engineNoticeKey`), or again
 * after its kind's cooldown (`memoryPressure`). A new engine start (its generation) tells everything afresh.
 */
function tellEngineNotice(d: CoreProjectSessionDeps, n: CoreProjectNotice, opts: { heldCopy?: boolean } = {}): void {
  const gen = coreEngineStartGeneration();
  if (gen !== engineNoticesGeneration) {
    engineNoticesGeneration = gen;
    engineNoticesTold = new Map();
    engineAudioNotices = [];
  }
  const banner = engineNoticeBanner(n, process.platform);
  if (!banner) return;
  const key = engineNoticeKey(n);
  const now = d.now().getTime();
  const last = engineNoticesTold.get(key);
  const cooldown = Object.prototype.hasOwnProperty.call(ENGINE_NOTICE_COOLDOWN_MS, n.kind) ? ENGINE_NOTICE_COOLDOWN_MS[n.kind] : null;
  if (last !== undefined && (opts.heldCopy === true || cooldown === null || now - last < cooldown)) return;
  engineNoticesTold.set(key, now);
  if (ENGINE_AUDIO_NOTICE_KINDS.has(n.kind)) {
    engineAudioNotices.push({ kind: n.kind, title: banner.title, message: banner.message, at: d.now().toISOString() });
  }
  d.warn(`[CoreProject] engine notice ${n.kind}: ${banner.title}`);
  // What comes of a lost output is told in the same place (output-loss-follow.ts): one notice, not two.
  toastBanner(d, banner, n.kind === 'deviceLost' ? LOST_TOAST_KEY : undefined);
}

/**
 * S-536: a plugin window of the open core project could not open (`pluginEditorUnavailable`: told at once), or
 * closed because the plugin host went down (`pluginEditorClosed {childDied}`: the windows of one restart in one
 * toast). Every other close says nothing. Nothing with no core project open (D-418: the C++ engine sends neither), but
 * for the master monitor chain, which is there without a project.
 */
function onEditorEvent(d: CoreProjectSessionDeps, name: string, params: Record<string, unknown>): void {
  if (!getCurrentCoreProject() && !isMasterMonitorEvent(params)) return;
  const step = editorEventStep(name, params, heldNoticeNames(d));
  if (step.kind === 'toast') {
    toastBanner(d, step.banner);
    return;
  }
  if (step.kind !== 'childDied') return;
  childDiedPhrases.push(step.phrase);
  if (childDiedTimer) return;
  // N5: told only while the project the windows were in is still the open one (the close and the adoption cancel it).
  const projectId = getCurrentCoreProject()?.id;
  childDiedTimer = setTimeout(() => {
    const phrases = childDiedPhrases;
    childDiedTimer = null;
    childDiedPhrases = [];
    if (getCurrentCoreProject()?.id === projectId) toastBanner(d, childDiedBanner(phrases));
  }, CHILD_DIED_GATHER_MS);
}

/** Refresh the open package's index row (only if it is still listed: N2). */
function refreshOpenRow(d: CoreProjectSessionDeps): void {
  const cur = getCurrentCoreProject();
  if (!cur) return;
  lastCommitRefreshAt = d.now().getTime();
  try {
    if (!d.library().refreshFromPackage(cur.path, { onlyIfPresent: true })) return;
    const after = d.library().get(cur.path);
    if (after && (after.name !== cur.name || after.tempo !== cur.tempo)) {
      updateCurrentCoreProject({ name: after.name, tempo: after.tempo });
    }
  } catch (err) {
    d.warn(`[CoreProject] library index refresh after a commit failed: ${message(err)}`);
  }
}

/**
 * `event.projectCommitted` (about every 2 s while the user edits): refresh the index row at most once per
 * COMMIT_REFRESH_MIN_INTERVAL_MS, with one trailing refresh, and once more at close (red team S8). The read skips an
 * unchanged project.json (library-index.ts `project_sha`).
 */
function onProjectCommitted(d: CoreProjectSessionDeps): void {
  prunePlaybackIssues(d);
  // S-614 (S-588 S3): a good commit ends a refusal: its banner goes (no "recovered" event; this is the signal).
  const held = getCurrentCoreProject();
  if (held && held.notices.some((n) => COMMIT_CLEARED_NOTICE_KINDS.has(n.kind))) {
    updateCurrentCoreProject({ notices: held.notices.filter((n) => !COMMIT_CLEARED_NOTICE_KINDS.has(n.kind)) });
    d.log('[CoreProject] a commit landed: the refusal is over');
    // In the place of "Not saved yet", which would stand beside "Project saved" otherwise.
    tellSavedNow(d, held.name);
  }
  if (!getCurrentCoreProject() || commitRefreshTimer) return;
  const wait = lastCommitRefreshAt + COMMIT_REFRESH_MIN_INTERVAL_MS - d.now().getTime();
  if (wait <= 0) {
    refreshOpenRow(d);
    return;
  }
  commitRefreshTimer = setTimeout(() => {
    commitRefreshTimer = null;
    refreshOpenRow(d);
  }, wait);
}

/** S-533: the held document's names, or null (no hook, nothing held, or the hook failed). Never throws. */
function heldNoticeNames(d: CoreProjectSessionDeps): CoreNoticeNames | null {
  try {
    return d.noticeNames?.() ?? null;
  } catch (err) {
    d.warn(`[CoreProject] the document's names could not be read for a notice: ${message(err)}`);
    return null;
  }
}

/** S-533: the held issues without those the document resolved (a plugin removed or replaced). */
function liveIssues(d: CoreProjectSessionDeps | null, issues: readonly CorePlaybackIssue[]): readonly CorePlaybackIssue[] {
  if (!d || issues.length === 0) return issues;
  const names = heldNoticeNames(d);
  return names ? pruneResolvedIssues(issues, names) : issues;
}

/** S-533: after a commit the document may have dropped a slot an issue names: the issue is resolved. */
function prunePlaybackIssues(d: CoreProjectSessionDeps): void {
  const cur = getCurrentCoreProject();
  const held = cur?.playbackIssues ?? [];
  if (held.length === 0) return;
  const kept = liveIssues(d, held);
  if (kept !== held) updateCurrentCoreProject({ playbackIssues: [...kept] });
}

function cancelCommitRefresh(): void {
  if (commitRefreshTimer) clearTimeout(commitRefreshTimer);
  commitRefreshTimer = null;
}

// ---------------------------------------------------------------------------------------------------------------
// Identity (S-496: doc 12 §8.2, §8.3; ADR 0006 D32; D-354; mgmt's NS4 ruling)
// ---------------------------------------------------------------------------------------------------------------

/** A fresh cloud documentId for the open project: its cloud sync state starts empty (never the original's). */
function freshDocumentId(d: CoreProjectSessionDeps, documentId: string, folder: string, from: ProjectPlace): void {
  try {
    d.freshDocumentId?.(documentId);
  } catch (err) {
    d.warn(`[CoreProject] dropping the cloud sync state of ${documentId} failed: ${message(err)}`);
  }
  d.copiedProject?.(from, { uuid: documentId, folder });
}

function cancelBusyReopen(): void {
  if (busyReopenTimer) clearTimeout(busyReopenTimer);
  busyReopenTimer = null;
}

/** The identity row of the open project (the header and binding:getState show it; null: nothing to show). */
export function coreIdentityRowFor(cur: CoreProjectState): IdentityRow | null {
  const spent = busyReopens !== null && busyReopens.path === cur.path && busyReopens.tries >= IDENTITY_BUSY_REOPEN_DELAYS_MS.length;
  return identityRow(cur.identity ?? null, { readOnly: cur.readOnly, songName: cur.name, identityUnavailable: coreIdentityUnavailable(), afterRetries: spent });
}

/** Rework S8: a question nobody answers within this bound counts as "not answered" (-1). */
export const CORE_QUESTION_TIMEOUT_MS = 120_000;

/** Re-read NS2: while the transport plays or an agent run is active, a due busy retry waits this long and asks again. */
export const BUSY_RETRY_DEFER_MS = 2_000;

/** Stop the busy retries (a user action or a later open, close or save-as; rework S9, re-read NS3). */
export function stopBusyRetries(): void {
  cancelBusyReopen();
  busyEpoch++;
}

/**
 * After an open is adopted: a `busy` identity retries the open IN PLACE with backoff (rework S9: `project.open` of
 * the same package again and a quiet adopt; no transport stop, no switch cleanup, no panel remount), at most 5 tries
 * over about 30 s, then the read-only "registry is busy" row with Reopen. A later open, a close or a save-as stops it,
 * and the count starts again at the next open of the package (it resets at close). A `conflict` asks the D-354
 * question once per open.
 */
function afterIdentity(d: CoreProjectSessionDeps, state: CoreProjectState, interactiveOpen: boolean): void {
  const identity = state.identity ?? null;
  if (identity?.state === 'busy' && identity.retryable) {
    const tries = busyReopens?.path === state.path ? busyReopens.tries : 0;
    busyReopens = { path: state.path, tries };
    const delay = IDENTITY_BUSY_REOPEN_DELAYS_MS[tries];
    cancelBusyReopen();
    if (delay === undefined) return;
    const epoch = busyEpoch;
    const due = (): void => {
      busyReopenTimer = null;
      const cur = getCurrentCoreProject();
      if (epoch !== busyEpoch || !cur || cur.path !== state.path || cur.identity?.state !== 'busy' || transition !== null || quitting) return;
      // Re-read NS2: the core's project.open is a full document switch (it stops the transport and fails reads in
      // flight): never while the user plays or an agent run works; ask again shortly, without spending a try.
      if (d.deferBusyRetry?.()) {
        busyReopenTimer = setTimeout(due, BUSY_RETRY_DEFER_MS);
        return;
      }
      // A retry is a full engine open. Reserve before spending a try and keep
      // the reservation through snapshot adoption. After a refusal leave the
      // explicit Reopen action available instead of replaying the old intent.
      const retire = (why: string): void => {
        if (epoch !== busyEpoch || getCurrentCoreProject()?.path !== state.path || quitting) return;
        busyReopens = { path: state.path, tries: IDENTITY_BUSY_REOPEN_DELAYS_MS.length };
        d.warn(`[CoreProject] the in-place retry of a busy-registry open failed: ${why}`);
      };
      void track(withRecordingGuard(d, () => {
        busyReopens = { path: state.path, tries: tries + 1 };
        return retryOpenInPlace(d, state.path, epoch);
      })).then((r) => {
        if (!r.success) retire(`${r.errorCode ?? ''} ${r.error ?? ''}`);
      }, err => retire(message(err)));
    };
    busyReopenTimer = setTimeout(due, delay);
    return;
  }
  busyReopens = null;
  // NN2: the open-time question only for an open a person started (a tool's open passes emitSwitchedEvent: false).
  if (identity?.state === 'conflict' && !state.readOnly && d.ask && interactiveOpen && conflictAskedFor !== state.path) {
    conflictAskedFor = state.path;
    void askWhichCopy(d, state, identity);
  }
}

/** Rework S9: the busy retry, in place: the same package opened again and adopted quietly. */
async function retryOpenInPlace(d: CoreProjectSessionDeps, packagePath: string, epoch: number): Promise<CoreOpenResult> {
  checkNotQuitting('the busy retry');
  const stale = (): boolean => quitting || epoch !== busyEpoch || getCurrentCoreProject()?.path !== packagePath;
  const saves = savesOf(packagePath);
  const again = await d.client.open(packagePath);
  // Re-read NS3: a user open, new, close or save-as moved the epoch while the RPC ran: the result is discarded
  // without a close or a clear (the newer project is theirs).
  if (stale()) return { success: false, errorCode: 'SUPERSEDED', error: 'a newer project action replaced this retry' };
  if (!again.ok) return { success: false, errorCode: again.errorCode, error: again.error };
  return adopt(d, again.data, { emitSwitchedEvent: false }, { quiet: true, stillCurrent: () => !stale(), saves });
}

async function askWhichCopy(d: CoreProjectSessionDeps, state: CoreProjectState, identity: CoreIdentity): Promise<void> {
  if (!d.ask) return;
  const q = chooseCopyQuestion(state.name, state.path, identity.otherPath);
  // Rework S5: the answer is for THIS project: its path and uuid are taken now, and checked before the RPC.
  const asked = { path: state.path, uuid: state.uuid };
  let choice: number;
  try {
    choice = await d.ask({ ...q, buttons: [...q.buttons] });
  } catch (err) {
    d.warn(`[CoreProject] the copy question could not be shown: ${message(err)}`);
    return;
  }
  if (choice !== 0 && choice !== 1) return; // "Decide later" or not answered: editing goes on, no push until answered
  const r = await resolveCoreIdentity(choice === 0, asked);
  if (!r.success) d.toast({ type: 'warning', title: 'Cloud arrangements not settled', message: r.error ?? 'The project identity could not be settled.' });
}

/**
 * `project.resolveIdentity {keep}` for the open project (D-354, NS4): `keep: true` keeps this folder's id (it may come
 * back `conflict` if the original appeared meanwhile); `keep: false` re-identifies this folder now (a fresh id).
 * Rework S5: `asked` is the project the question was about; a different open project is refused `PROJECT_CHANGED`
 * BEFORE the RPC (the core's method names no project), and the reply is adopted only if it is still open.
 */
export async function resolveCoreIdentity(
  keep: boolean,
  asked?: { path: string; uuid: string }
): Promise<{ success: boolean; projectId?: string; identity?: CoreIdentity | null; error?: string; errorCode?: string }> {
  const cur = getCurrentCoreProject();
  if (!cur) return { success: false, errorCode: 'NO_PROJECT', error: 'No core project is open.' };
  const changed = { success: false, errorCode: 'PROJECT_CHANGED', error: 'The project changed while the question was open; nothing was settled.' };
  if (asked && (asked.path !== cur.path || asked.uuid !== cur.uuid)) return changed;
  const r = await coreAppDataClient().resolveIdentity(keep, { actor: 'app' });
  if (!r.ok) return { success: false, errorCode: r.errorCode, error: resolveIdentityRefusal(r.errorCode) };
  if (getCurrentCoreProject()?.path !== cur.path) return changed;
  adoptResolvedIdentity(r.data.projectId, r.data.identity);
  return { success: true, projectId: r.data.projectId, identity: r.data.identity };
}

/** The settled identity (and, after `keep: false`, the fresh id) on the open project. */
export function adoptResolvedIdentity(projectId: string, identity: CoreIdentity | null): void {
  const d = deps();
  const cur = getCurrentCoreProject();
  if (!cur) return;
  const patch: Partial<CoreProjectState> = { identity };
  if (projectId !== cur.uuid) {
    patch.uuid = projectId;
    freshDocumentId(d, projectId, cur.path, { uuid: cur.uuid, folder: cur.path });
  }
  updateCurrentCoreProject(patch);
  try {
    d.library().refreshFromPackage(cur.path, { onlyIfPresent: true });
  } catch (err) {
    d.warn(`[CoreProject] library index refresh after the identity was settled failed: ${message(err)}`);
  }
}

/** The push gate's view of the session (core-cloud-identity.ts `gateCoreCloudPush`; S7's push calls it). */
export function corePushGateDeps(): PushGateDeps {
  return {
    project: () => {
      const cur = getCurrentCoreProject();
      return cur ? { uuid: cur.uuid, name: cur.name, path: cur.path, readOnly: cur.readOnly, identity: cur.identity ?? null } : null;
    },
    identityUnavailable: coreIdentityUnavailable,
    ask: (q) => (deps().ask ? (deps().ask as NonNullable<CoreProjectSessionDeps['ask']>)(q) : Promise.resolve(-1)),
    interactive: () => (deps().interactive ? (deps().interactive as NonNullable<CoreProjectSessionDeps['interactive']>)() : deps().ask !== undefined),
    adoptResolved: adoptResolvedIdentity,
    actor: () => 'app',
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Close
// ---------------------------------------------------------------------------------------------------------------

/**
 * project.close, bounded when asked; the state and binding are cleared whatever the core answers. Sent ONCE: the core
 * drains in-flight writes itself (doc 12 §8.1, the barrier), so an ENGINE_BUSY or a timeout is reported, never
 * retried, and the quit keeps its bound. While the close runs, `isCoreProjectClosing()` is set so no panel data write
 * is sent into the barrier.
 */
// A lost close reply does not authorize another open just because the local
// binding was detached. Only a fresh client may begin a different session.
const unresolvedDepartures = new WeakSet<CoreProjectClient>();
const closingClients = new WeakMap<CoreProjectClient, Promise<void>>();
const departureUnknown = 'Lab could not verify that the previous project closed. Restart Lab and check the original project before switching.';

/** `chosen`: whoever closes has said that the changes that are not saved may go, so nobody is told once more. */
async function closeNow(d: CoreProjectSessionDeps, timeoutMs?: number, requireReceipt: boolean | 'switch' = false, chosen = false): Promise<CoreCloseResult> {
  // Join an outgoing close even if Quit exhausted its transition wait. Never
  // issue another commit or reuse the other caller's receipt for relaunch.
  const pending = closingClients.get(d.client);
  if (pending) {
    if (requireReceipt === true) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([pending, new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs ?? CORE_QUIT_CLOSE_BOUND_MS);
        })]);
      } finally { if (timer) clearTimeout(timer); }
    }
    return { success: false, errorCode: 'CLOSE_IN_PROGRESS', error: 'Another project close owns the save receipt.' };
  }
  let done!: () => void;
  closingClients.set(d.client, new Promise<void>(resolve => { done = resolve; }));
  try { return await closeOwned(d, timeoutMs, requireReceipt, chosen); }
  finally { closingClients.delete(d.client); done(); }
}

async function closeOwned(d: CoreProjectSessionDeps, timeoutMs: number | undefined, requireReceipt: boolean | 'switch', chosen: boolean): Promise<CoreCloseResult> {
  const cur = getCurrentCoreProject();
  if (!cur) return { success: true };
  // S-496 (§8.1): panel data the host still holds goes out BEFORE the close starts (bounded); none is sent after.
  const revision = currentBindingRevision();
  const changed = () => revision !== currentBindingRevision() || getCurrentCoreProject()?.id !== cur.id;
  const stale = { success: false, errorCode: 'PROJECT_CHANGED', error: 'The active project changed during close.' } as const;
  const flushing = coreAppDataBeforeClose();
  if (flushing) await flushing;
  if (changed()) return stale;
  clearCorePluginHostView(); // S-533: the plugin host line does not outlive its project
  lastClosedProject = { path: cur.path, name: cur.name };
  cancelCommitRefresh();
  setCoreProjectClosing(true);
  const finishAttempt = beginCloseAttempt(cur.uuid);
  let result: CoreCallResult<CoreCloseReply | void>;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    result = timeoutMs
      ? await Promise.race([
          d.client.close(timeoutMs),
          new Promise<CoreCallResult<CoreCloseReply | void>>((resolve) => {
            timer = setTimeout(() => resolve({ ok: false, errorCode: 'RPC_TIMEOUT', error: `project.close took over ${timeoutMs} ms` }), timeoutMs);
          }),
        ])
      : await d.client.close();
  } catch (err) {
    result = { ok: false, errorCode: 'ENGINE_ERROR', error: message(err) };
  } finally {
    if (timer) clearTimeout(timer);
    setCoreProjectClosing(false);
  }
  if (!result.ok || !result.data) unresolvedDepartures.add(d.client);
  const outcome = result.ok ? result.data : undefined;
  const uncertain = !outcome || outcome.incompleteReceipt || outcome.refused ||
    outcome.failed != null || outcome.code != null || (outcome.unsavedCount ?? 0) > 0;
  finishAttempt(outcome?.saved === false ? 'unsaved' : uncertain ? 'unknown' :
    outcome?.saved === true ? 'saved' : 'acknowledged', outcome?.warnings?.length);
  if (changed()) return stale;
  // The close's own commit publishes projectCommitted before the reply: that refresh is the one below.
  cancelCommitRefresh();
  // The close's commit moved the package: one last row refresh (S8), before the state goes.
  refreshOpenRow(d);
  if (changed()) return stale;
  setCurrentCoreProject(null);
  if (getCurrentCoreProject()) return stale;
  const detachedRevision = currentBindingRevision();
  cancelChildDiedToast(); // S-536 N5: the closed project's windows are not told under the next one
  d.document?.clear();
  // S-502: the arrangement session ended with the close.
  try {
    d.arrangementSession?.('closed');
  } catch (err) {
    d.warn(`[CoreProject] the arrangement session hook failed at close: ${message(err)}`);
  }
  // S-496: no side-write durability is waited for past the close (each waiter hears `abandoned`).
  coreAppDataOnClose();
  cancelBusyReopen();
  busyEpoch++;
  busyReopens = null;
  conflictAskedFor = null;
  d.applyBinding(null);
  if (!result.ok) {
    // The core's durable tail is replayed at the next open (ADR 0006 D5), so a failed close loses nothing committed.
    d.warn(`[CoreProject] project.close for ${cur.path} failed: ${result.errorCode}: ${result.error}`);
    return { success: false, error: result.error };
  }
  // Quit and replacement have their own receipt/adoption rules. Only a
  // successful explicit close releases the dot before the tool returns.
  if (!requireReceipt && currentBindingRevision() === detachedRevision && !getCurrentCoreProject()) {
    releaseClosedDocument(cur.id);
  }
  // S-614 (S-588 S8): a close whose commit did not land is never reported as a clean save.
  // #233 item 10: the close's save warnings (the quit's close too: logged, and shown while a window is up).
  const told = tellSaveWarnings(d, outcome ? outcome.warnings : undefined, 'Close');
  if (outcome && outcome.saved === false) {
    const o: CoreCloseOutcome = { saved: false, refused: outcome.refused, code: outcome.code, path: outcome.path, unsavedCount: outcome.unsavedCount, failed: outcome.failed };
    const said = closeUnsavedMessage(cur.name, o) ?? '';
    rememberUnsavedClose({ path: cur.path, projectName: cur.name, saved: false, refused: o.refused, code: o.code, unsavedCount: o.unsavedCount, failed: o.failed, message: said, at: d.now().toISOString() });
    endedRefusalTold = o.refused ? `${String(o.code)}|${o.path ?? ''}|${cur.path}` : endedRefusalTold;
    d.warn(`[CoreProject] Closed ${cur.path} UNSAVED (${o.refused ? `refused ${o.code ?? '?'}` : `failed: ${o.failed ?? '?'}`}, ${o.unsavedCount ?? '?'} unsaved)`);
    if (!chosen) toastBanner(d, { severity: o.refused ? 'warning' : 'error', title: 'Closed without saving', message: said, sticky: false });
    return { success: true, saved: false, message: said, ...told };
  }
  d.log(`[CoreProject] Closed ${cur.path}`);
  // A legacy success can omit saved. Contradictory evidence is never a
  // compatible success, even if the engine also returned saved=true.
  if (requireReceipt === 'switch' && uncertain) {
    return { success: false, error: outcome ? 'The previous project’s save could not be verified.' : departureUnknown, ...told };
  }
  // Never upgrade an acknowledgement or conflicting evidence into proof of a save.
  return { success: true, ...(!uncertain && outcome?.saved === true ? { saved: true } : {}), ...(!uncertain && outcome?.saved === null ? { acknowledged: true as const } : {}), ...told };
}

/**
 * Close the open core project, if any. An open or save-as in flight is waited for first, at most `waitMs` (default
 * the close bound), so the quit never closes under a running transition (red team S7, N6).
 */
export async function closeCoreProject(opts?: { timeoutMs?: number; waitMs?: number; requireReceipt?: boolean; expected?: CoreProjectState; discardUnsaved?: boolean }): Promise<CoreCloseResult> {
  const d = deps();
  const expected = opts?.expected;
  if (opts?.requireReceipt) stopBusyRetries();
  const pending = transition;
  if (pending) {
    const waitMs = opts?.waitMs ?? opts?.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      pending.then(() => undefined, () => undefined),
      ...(waitMs ? [new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })] : []),
    ]);
    if (timer) clearTimeout(timer);
    if (transition === pending) d.warn('[CoreProject] closing while a project operation is still running (it did not finish in time)');
  }
  const stillPending = transition !== null;
  if (!opts?.requireReceipt) {
    if (expected && expected !== getCurrentCoreProject()) {
      return { success: false, errorCode: 'PROJECT_CHANGED', error: 'The active project changed. Check it before closing.' };
    }
    return withRecordingGuard(d, async () => {
      const dropped = await unsavedInMemory();
      if (dropped && !opts?.discardUnsaved) return leavingRefusal(dropped);
      stopBusyRetries();
      const closed = await closeNow(d, opts?.timeoutMs, false, dropped !== null);
      return dropped && closed.success ? { ...closed, saved: false, message: closed.message ?? unsavedInMemoryMessage(dropped), dropped } : closed;
    });
  }
  const closed = await closeNow(d, opts?.timeoutMs, opts?.requireReceipt);
  if (opts?.requireReceipt && stillPending && (closed.saved === true || closed.acknowledged)) return { ...closed, saved: undefined, acknowledged: undefined };
  return closed;
}

/**
 * The quit's core step (re-read S-G): no further open / rollback / reopen step may start (they check the flag), then
 * at most CORE_QUIT_TOTAL_BOUND_MS in all: the wait for a transition in flight gets what the 10 s close leaves.
 */
export async function closeCoreProjectForQuit(): Promise<CoreCloseResult> {
  beginCoreQuit();
  return closeCoreProject({ requireReceipt: true, timeoutMs: CORE_QUIT_CLOSE_BOUND_MS, waitMs: CORE_QUIT_TOTAL_BOUND_MS - CORE_QUIT_CLOSE_BOUND_MS });
}

/** The quit deps index.ts wires (re-read S-H: testable here). */
export function coreQuitDeps(): { isCoreProject(): boolean; closeCoreProject(): Promise<CoreCloseResult> } {
  return {
    // N6: a core open or save-as in flight counts as core (never a legacy capture against the core).
    isCoreProject: (): boolean => getCurrentCoreProject() !== null || transition !== null,
    closeCoreProject: closeCoreProjectForQuit,
  };
}

/** One bounded project.close of a package the app never adopted (re-read S-C). Never throws. */
async function closeUnadopted(d: CoreProjectSessionDeps, why: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const r = await Promise.race([
      d.client.close(CORE_QUIT_CLOSE_BOUND_MS),
      new Promise<CoreCallResult<void>>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, errorCode: 'RPC_TIMEOUT', error: 'project.close timed out' }), CORE_QUIT_CLOSE_BOUND_MS);
      }),
    ]);
    if (!r.ok) d.warn(`[CoreProject] closing the unadopted package (${why}) failed: ${r.errorCode}`);
  } catch (err) {
    d.warn(`[CoreProject] closing the unadopted package (${why}) failed: ${message(err)}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Open / new
// ---------------------------------------------------------------------------------------------------------------

type Outgoing = { kind: 'core'; path: string; name: string } | null;

/** S-614 (S-588 Q3): the open's notices plus the snapshot's refusal when no notice of the open tells it. */
function withSnapshotRefusal(notices: CoreProjectNotice[], refused: CoreRefusal | undefined): CoreProjectNotice[] {
  return refused && !refusalTold(notices, refused) ? [...notices, refusalNotice(refused)] : notices;
}

/** The open's reply is in: read the snapshot head, set the state, index it, tell the panels. */
async function adopt(
  d: CoreProjectSessionDeps,
  reply: CoreOpenReply,
  hooks?: CoreOpenHooks,
  how: { quiet?: boolean; stillCurrent?: () => boolean; saves?: (generation: number) => string | null } = {}
): Promise<CoreOpenResult> {
  const superseded: CoreOpenResult = { success: false, errorCode: 'SUPERSEDED', error: 'a newer project action replaced this open' };
  if (how.stillCurrent && !how.stillCurrent()) return superseded;
  // S-485: one snapshot read feeds both the head and the read model, when both sides can. The events are attached
  // and buffered from here on, so one that shares a chunk with the snapshot reply is not lost (red team S1c).
  attachEvents(d);
  const withDocument = d.document !== undefined && d.client.snapshot !== undefined;
  if (withDocument) d.document?.opening();
  let full: CoreCallResult<{ head: CoreSnapshotHead; raw: unknown }> | null = null;
  if (withDocument && d.client.snapshot) {
    try {
      full = await d.client.snapshot();
    } catch (err) {
      // Round 3 N-6: a thrown read takes the failure path below (the store is cleared, the open rolls back).
      full = { ok: false, errorCode: 'ENGINE_ERROR', error: err instanceof Error ? err.message : String(err) };
    }
  }
  const head = full ? (full.ok ? { ok: true as const, data: full.data.head } : full) : await d.client.snapshotHead();
  // Re-read NS3: never close, clear or adopt for a retry a newer project action replaced.
  if (how.stillCurrent && !how.stillCurrent()) return superseded;
  if (!head.ok) {
    // The core holds the package; release it rather than leave the app pointing at nothing.
    d.warn(`[CoreProject] project.snapshot after the open failed: ${head.errorCode}: ${head.error}`);
    d.document?.clear();
    try {
      await d.client.close();
    } catch {
      /* best effort */
    }
    return { success: false, errorCode: head.errorCode, error: head.error };
  }
  const pkg = canonicalPackagePath(reply.path);
  const id = coreProjectId(pkg);
  const readOnly = head.data.readOnly !== null || reply.mode !== 'readWrite';
  const prior = getCurrentCoreProject();
  if (full?.ok && d.document) {
    const held = d.document.adopt(full.data.raw, id);
    if (!held.ok) {
      d.warn(`[CoreProject] the project document after the open cannot be read: ${held.error}`);
      try {
        await d.client.close();
      } catch {
        /* best effort */
      }
      return { success: false, errorCode: 'REPLY_SHAPE', error: held.error };
    }
  }
  const state: CoreProjectState = {
    id,
    path: pkg,
    uuid: head.data.project.id,
    name: head.data.project.name,
    tempo: head.data.project.tempo,
    // S-496 (D32): the snapshot's identity is the latest (the open's reply carries the same block).
    identity: head.data.identity !== undefined ? head.data.identity : (reply.identity ?? null),
    mode: reply.mode,
    readOnly,
    readOnlyWhy: head.data.readOnly,
    seq: reply.seq,
    // S-504 (D31 B2): only when the core sent one, so a core before track B leaves the state as it was.
    ...((head.data.openEpoch ?? reply.openEpoch) !== undefined ? { openEpoch: head.data.openEpoch ?? reply.openEpoch } : {}),
    committed: reply.committed,
    notices: keepNotices([], withSnapshotRefusal([...(insideStudio(pkg) ? [{ kind: 'insideStudio' }] : []), ...reply.notices].map((n) => withKeptFolder(withLaterEdits(withSaveTime(withConvertedSceneNames(n, (sid) => d.sceneName?.(sid) ?? null), how.saves ?? savesOf(pkg)), reply.replayed), path.join(pkg, 'trash'))), head.data.refused)),
    setAside: readSetAsideOf(d, pkg),
    // S-533: the busy retry reopens the package in place, and the core does not send its playback notices again.
    ...(prior?.path === pkg && prior.playbackIssues && prior.playbackIssues.length > 0 ? { playbackIssues: prior.playbackIssues } : {}),
    openedAt: d.now().getTime(),
  };
  cancelChildDiedToast(); // S-536 N5: a gathered restart toast belongs to the project it happened in
  // S-614: a new open starts its own commit generations (the busy retry of the same package keeps the newest seen).
  if (prior?.path !== pkg) lastCommittedGeneration = null;
  noteCommittedGeneration(head.data.committed.generation);
  noteCommittedGeneration(reply.committed.generation);
  // S-761 (red team F4): a burst gathered before this adoption is the outgoing document's (even of the same project).
  dropPendingPlaybackEvents();
  noteProjectAdopted();
  setCurrentCoreProject(state);
  applySnapshotPlayback(d, head.data);
  lastCommitRefreshAt = d.now().getTime();
  attachEvents(d);
  // S-533: the playback notices the core sent before the snapshot was adopted (each is sent once).
  const early = earlyPlaybackNotices;
  earlyPlaybackNotices = [];
  for (const n of early) onProjectNotice(d, n);
  // S-502: a new core session: the arrangement client's heads are void; the in-flight chunk and the lyrics follow.
  try {
    d.arrangementSession?.('opened', state);
  } catch (err) {
    d.warn(`[CoreProject] the arrangement session hook failed at open (the open stands): ${message(err)}`);
  }
  try {
    d.intentSession?.('opened');
  } catch (err) {
    d.warn(`[CoreProject] the in-flight intent hook failed at open (the open stands): ${message(err)}`);
  }
  // S-496 (§8.3): the open re-identified a copy (`reidentified` in its notices): the fresh id starts with no cloud
  // sync state, exactly like a Save As. `identityUnavailable` among them is engine-wide.
  for (const n of reply.notices) {
    if (n.kind === 'reidentified') freshDocumentId(d, state.uuid, pkg, { uuid: typeof n.copiedFrom === 'string' ? n.copiedFrom : state.uuid, folder: pkg });
    if (n.kind === 'identityUnavailable' && coreIdentityUnavailable() === null) {
      setCoreIdentityUnavailable(typeof n.why === 'string' && n.why !== '' ? n.why : 'no project registry');
    }
  }
  d.applyBinding({ projectId: id, projectName: state.name, path: pkg });
  try {
    d.library().recordOpened(pkg, { uuid: state.uuid, name: state.name, tempo: state.tempo }, d.now().toISOString());
  } catch (err) {
    d.warn(`[CoreProject] library index write at open failed (the open stands): ${message(err)}`);
  }
  if (!how.quiet) {
    // S-516: a setAside the open's audioSourceMissing explains is said once (openNoticeBanners).
    for (const b of openNoticeBanners(state.notices)) toastBanner(d, b);
    if (!reply.notices.some((n) => noticeBanner(n)?.sticky)) {
      const b = stickyBanner(reply.mode, head.data.readOnly, []);
      if (b) toastBanner(d, b);
    }
    // N5: the boot forwarder may have recorded identityUnavailable before the session listened: say it once.
    const unavailable = coreIdentityUnavailable();
    if (unavailable !== null && !identityUnavailableTold) {
      identityUnavailableTold = true;
      const b = noticeBanner({ kind: 'identityUnavailable', why: unavailable });
      if (b) toastBanner(d, b);
    }
  }
  // Rework S9: an in-place busy retry never remounts the panels (the document store's swap is the only change).
  if (!how.quiet) d.emitProjectLoaded();
  if (!how.quiet) {
    try {
      d.announceDeckSession?.();
    } catch (err) {
      d.warn(`[CoreProject] the deck session announce failed (the open stands): ${message(err)}`);
    }
  }
  if (hooks?.emitSwitchedEvent !== false && !how.quiet) d.emitSwitched(id);
  d.log(`[CoreProject] Opened ${pkg} (${reply.mode}${reply.replayed ? `, ${reply.replayed} edits replayed` : ''})`);
  afterIdentity(d, state, hooks?.emitSwitchedEvent !== false && !how.quiet);
  return { success: true, kind: 'core', projectId: id, projectPath: pkg, projectName: state.name, readOnly, notices: state.notices };
}

/** B2: put back what ran before a failed open: the outgoing project. */
async function rollBack(
  d: CoreProjectSessionDeps,
  outgoing: Outgoing,
  failure: { errorCode: string; error: string },
  hooks?: CoreOpenHooks
): Promise<CoreOpenResult> {
  let restored = false;
  let note = '';
  try {
    checkNotQuitting('the rollback');
    if (outgoing?.kind === 'core') {
      // Core to core: the engine never changed.
      earlyPlaybackNotices = []; // S-533: the failed open's notices are not the outgoing project's
      const saves = savesOf(outgoing.path);
      const again = await d.client.open(outgoing.path);
      checkNotQuitting('adopting the reopened project');
      const back = again.ok ? await adopt(d, again.data, hooks, { saves }) : { success: false, error: again.error };
      restored = back.success;
      note = restored ? ` "${outgoing.name}" was reopened.` : ` "${outgoing.name}" could not be reopened (${back.error ?? 'unknown error'}); open it from Projects.`;
    }
  } catch (err) {
    if (err instanceof QuitAbort) {
      // S-G: the quit began: nothing more is started; the quit's own close and engine stop take it from here.
      return { success: false, errorCode: 'APP_QUITTING', error: err.message, restored: false };
    }
    note = ` The previous project could not be reopened (${message(err)}); open it from Projects.`;
  }
  d.warn(`[CoreProject] open failed after the outgoing project closed (${failure.errorCode}); rolled back: ${restored ? 'restored' : 'not restored'}`);
  return { success: false, errorCode: failure.errorCode, error: `${failure.error}${note}`, restored };
}

/** So long a door waits for the engine's word on what is not saved. */
const LEAVING_ANSWER_MS = 3_000;
const FOLDER_ANSWER_MS = 1_000;

/** The project's folder is not there, or its drive does not answer. One that may only not be read is there. */
async function projectFolderAway(folder: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const there = fs.promises.stat(folder).then((stat) => stat.isDirectory(), (err: NodeJS.ErrnoException) => err.code === 'EACCES' || err.code === 'EPERM');
  const silent = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), FOLDER_ANSWER_MS); });
  return !(await Promise.race([there, silent]).finally(() => clearTimeout(timer)));
}
/** How many engines had ended when the write failed: one more, and what it held is gone. */
let enginesEndedAtFailure = 0;

/**
 * The changes that would be gone if the open project were left now, or null: a write failed, and they are in the
 * engine's memory only. The engine's close does not say so. It is asked each time, because an engine that was started
 * again has them no more, and one that can write again saves them at the close. One that is there and does not answer,
 * as on a dead disk, still has them; with its process they are gone.
 */
export async function unsavedInMemory(): Promise<UnsavedInMemory | null> {
  const cur = getCurrentCoreProject();
  if (!cur || !isWriteFailedReadOnly(cur.mode, cur.readOnlyWhy)) return null;
  const unsaved = unsavedAfterWriteFailed(cur);
  if (unsaved === 0) return null;
  const { client } = deps();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reply = await Promise.race([
    client.snapshotHead().catch(() => null),
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), LEAVING_ANSWER_MS); }),
  ]).finally(() => clearTimeout(timer));
  const kept = reply?.ok ? isWriteFailedReadOnly(reply.data.mode, reply.data.readOnly)
    : reply?.errorCode !== 'NO_PROJECT' && enginesEnded() === enginesEndedAtFailure;
  if (!kept) return null;
  const gone = mayBeDriveGoneText(cur.readOnlyWhy, process.platform) && await projectFolderAway(cur.path);
  return { projectName: cur.name, changes: unsaved, cause: gone ? 'drive-gone' : unsavedCause(cur.readOnlyWhy) };
}

/** The refusal to leave them, for every door that was not told to go on without them. */
export const leavingRefusal = (left: UnsavedInMemory): { success: false; errorCode: 'OUTGOING_UNSAVED'; error: string } => ({
  success: false, errorCode: 'OUTGOING_UNSAVED', error: `${unsavedInMemoryMessage(left)} Nothing was closed. ${keepUnsavedAdvice(left)}`,
});

/** The steps every core open shares, after the target is chosen (see the header: check, close, open, roll back). */
async function establish(
  d: CoreProjectSessionDeps,
  packagePath: string,
  how: { create: false } | { create: true; name: string; scene?: Record<string, unknown> },
  hooks?: CoreOpenHooks
): Promise<CoreOpenResult> {
  hooks?.broadcastLoadingState?.(true);
  // S-A: from here until adopt or the rollback, the outgoing legacy project is never "the bound project".
  setCoreProjectOpening(true);
  try {
    checkNotQuitting('the open');
    // 1. Check first (B2): nothing has been closed when these refuse.
    const dropped = await unsavedInMemory();
    if (dropped && !hooks?.discardUnsaved) return leavingRefusal(dropped);
    if (!how.create) {
      const target = await preflightOpenTargetWaiting(packagePath, d.homeDir());
      checkNotQuitting('the open');
      if (!target.ok) return { success: false, errorCode: target.errorCode, error: target.error };
    }
    if (how.create) {
      try {
        fs.mkdirSync(path.dirname(packagePath), { recursive: true });
      } catch (err) {
        return { success: false, errorCode: 'PROJECT_FOLDER', error: `Could not create ${path.dirname(packagePath)}: ${message(err)}` };
      }
      const target = preflightCreateTarget(packagePath, d.homeDir());
      if (!target.ok) return { success: false, errorCode: target.errorCode, error: target.error };
    }

    // 2. Stop, close the outgoing project, and clean up exactly as a legacy switch does (B1).
    checkNotQuitting('closing the outgoing project');
    try {
      await d.client.stopTransport();
    } catch (err) {
      d.warn(`[CoreProject] transport stop before the open failed (continuing): ${message(err)}`);
    }
    const cur = getCurrentCoreProject();
    const outgoing: Outgoing = cur ? { kind: 'core', path: cur.path, name: cur.name } : null;
    if (cur) {
      const closed = await closeNow(d, undefined, 'switch', dropped !== null);
      if (!closed.success) {
        return { success: false, restored: false, errorCode: 'OUTGOING_UNCONFIRMED',
          error: unresolvedDepartures.has(d.client) ? departureUnknown : closed.error };
      }
      if (!dropped && (closed.saved === false || closed.warnings?.length)) {
        return { success: false, restored: false, errorCode: 'OUTGOING_UNSAVED',
          error: closed.message ?? 'The previous project closed with save warnings. Check the original project before switching.' };
      }
    }
    try {
      await d.cleanupForSwitch();
    } catch (err) {
      d.warn(`[CoreProject] project-switch cleanup failed (continuing): ${message(err)}`);
    }

    try {
      // 3. The open, the snapshot; 4. any failure rolls back.
      checkNotQuitting('project.open');
      // S-533: the core publishes the new project's playback notices right after the open's reply (once each): listen
      // from before the request, and keep only what this open's project sends.
      earlyPlaybackNotices = [];
      attachEvents(d);
      const send = (): Promise<CoreCallResult<CoreOpenReply>> => (how.create ? d.client.create(packagePath, how.name, how.scene) : d.client.open(packagePath));
      const saves = savesOf(packagePath);
      let opened = await send();
      if (!opened.ok && opened.errorCode === 'ENGINE_BUSY' && outgoing?.kind === 'core') {
        // N3: the core's switch barrier was still draining the close; wait it out ONCE (not a retry loop on close).
        await new Promise((resolve) => setTimeout(resolve, CORE_SWITCH_DRAIN_MS));
        checkNotQuitting('project.open');
        opened = await send();
      }
      if (!opened.ok) {
        d.warn(`[CoreProject] ${how.create ? 'project.new' : 'project.open'} ${packagePath}: ${opened.errorCode}: ${opened.error}`);
        // S-C: a timeout or an unreadable reply may mean the core opened it anyway: release it before rolling back.
        if (opened.errorCode === 'RPC_TIMEOUT' || opened.errorCode === 'REPLY_SHAPE') await closeUnadopted(d, opened.errorCode);
        return await rollBack(d, outgoing, { errorCode: opened.errorCode, error: describeOpenFailure(opened.errorCode, opened.error) }, hooks);
      }
      if (quitting) {
        await closeUnadopted(d, 'the app is quitting');
        return { success: false, errorCode: 'APP_QUITTING', error: 'The app is quitting.' };
      }
      // 5. Adopt (a failed snapshot closes the package again, then rolls back).
      const adopted = await adopt(d, opened.data, hooks, { saves });
      if (!adopted.success) {
        return await rollBack(d, outgoing, { errorCode: adopted.errorCode ?? 'OPEN_FAILED', error: adopted.error ?? 'The project did not open.' }, hooks);
      }
      return dropped ? { ...adopted, dropped } : adopted;
    } catch (err) {
      if (err instanceof QuitAbort) return { success: false, errorCode: 'APP_QUITTING', error: err.message };
      throw err;
    }
  } catch (err) {
    if (err instanceof QuitAbort) return { success: false, errorCode: 'APP_QUITTING', error: err.message };
    throw err;
  } finally {
    setCoreProjectOpening(false);
    hooks?.broadcastLoadingState?.(false);
  }
}

/** Reserve before effects, and retain ownership through adoption, rollback and New's seed. */
async function withRecordingGuard<T extends CoreOpenResult | CoreSaveResult>(
  d: CoreProjectSessionDeps, change: () => Promise<T>,
): Promise<T | { success: false; errorCode: string; error: string }> {
  if (unresolvedDepartures.has(d.client)) return { success: false, errorCode: 'OUTGOING_UNCONFIRMED', error: departureUnknown };
  if (!d.reserveRecordingProjectChange) return change();
  const release = d.reserveRecordingProjectChange();
  if (!release) return {
    success: false, errorCode: 'RECORDING_UNRESOLVED',
    error: 'Project change paused. Check the Recorder and finish the current take before trying again.',
  };
  try { return await change(); } finally { release(); }
}

/**
 * The projects on this computer that go on from the one at `source`, the last used first. A copy gets an id of its own when it
 * is first opened, and its manifest keeps the id it was copied from.
 */
export async function localCopiesOf(source: string, uuid: string): Promise<Array<{ path: string; savedAt: string | null }>> {
  const d = deps();
  const from = canonicalPackagePath(source);
  const rows = d.library().list().filter((row) => row.path !== from && !cloudSyncedReason(row.path, d.homeDir()));
  const found = await Promise.all(rows.map(async (row) => {
    try {
      const m = JSON.parse(await fs.promises.readFile(path.join(row.path, 'manifest.json'), 'utf8')) as { copiedFrom?: unknown; savedAt?: unknown } | null;
      if (row.uuid !== uuid && m?.copiedFrom !== uuid) return [];
      return [{ path: row.path, savedAt: typeof m?.savedAt === 'string' ? m.savedAt : row.updatedAt }];
    } catch {
      return []; // gone, or not to be read now: not one to offer
    }
  }));
  return found.flat();
}

/** Open a core project (doc 12 §2.2). Refused for a path that is not a `.sasproject`. */
export async function openCoreProject(ref: Extract<ProjectRef, { kind: 'core' }>, hooks?: CoreOpenHooks): Promise<CoreOpenResult> {
  const d = deps();
  return withRecordingGuard(d, () => openAdmitted(d, ref, hooks));
}

/**
 * Open a project that `prepare` first makes in the folder for new projects (a project file: project-archive.ts). What
 * can refuse an open is asked before, so a refusal leaves nothing behind.
 */
export async function openPreparedCoreProject(
  prepare: (folder: string) => Promise<{ ok: true; path: string } | { ok: false; errorCode: string; error: string }>, hooks?: CoreOpenHooks,
): Promise<CoreOpenResult> {
  const d = deps();
  return withRecordingGuard(d, async (): Promise<CoreOpenResult> => {
    hooks?.broadcastLoadingState?.(true);
    let handedOver = false;
    try {
      const left = await unsavedInMemory();
      if (left && !hooks?.discardUnsaved) return leavingRefusal(left);
      const folder = d.defaultProjectsFolder();
      const cloud = cloudSyncedReason(folder, d.homeDir());
      if (cloud) return { success: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: cloudCreateRefusal(cloud) };
      const made = await prepare(folder);
      if (!made.ok) return { success: false, errorCode: made.errorCode, error: made.error };
      handedOver = true;
      return await openAdmitted(d, { kind: 'core', path: made.path }, hooks);
    } finally {
      if (!handedOver) hooks?.broadcastLoadingState?.(false); // the open takes its own away
    }
  });
}

async function openAdmitted(d: CoreProjectSessionDeps, ref: Extract<ProjectRef, { kind: 'core' }>, hooks?: CoreOpenHooks): Promise<CoreOpenResult> {
  stopBusyRetries(); // rework S9: a later open stops the busy retries
  if (!isSasprojectPath(ref.path)) {
    return { success: false, errorCode: 'NOT_A_PACKAGE', error: describeOpenFailure('NOT_A_PACKAGE', '') };
  }
  const opened = await track(establish(d, path.resolve(ref.path), { create: false }, hooks));
  // S-533: one read of the plugin host's state at the open, so the header's line is right before the first event.
  // Through the session's own client (a lifecycle fake has none, and nothing is read then).
  if (opened.success && d.client.pluginHostState) {
    void d.client.pluginHostState().then(seedCorePluginHostView).catch(() => undefined);
  }
  return opened;
}

/** A file-system-safe project folder name. */
export function sanitizeProjectName(name: string): string {
  const visible = Array.from(name, (ch) => (ch.charCodeAt(0) < 0x20 ? ' ' : ch)).join('');
  const cleaned = visible.replace(/[/\\:*?"<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  return cleaned.length > 0 ? withoutDeviceName(cutText(cleaned, 120)) : 'Untitled';
}

/** `<folder>/<name>.sasproject`, or `<name> 2.sasproject` … when taken. */
export function uniquePackagePath(folder: string, name: string): string {
  const base = sanitizeProjectName(name);
  for (let i = 1; i < 1000; i++) {
    const candidate = path.join(folder, `${i === 1 ? base : `${base} ${i}`}.${SASPROJECT_EXTENSION}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(folder, `${base} ${Date.now()}.${SASPROJECT_EXTENSION}`);
}

export interface NewCoreProjectOptions {
  name?: string;
  folder?: string;
  /** Without "Scene 1": the caller brings the scenes (a song from the Web). */
  empty?: boolean;
}

/** New core project (doc 12 §2.2 "New"): `project.new {path}` in the default folder, then the open's steps. */
export async function newCoreProject(opts?: NewCoreProjectOptions, hooks?: CoreOpenHooks): Promise<CoreOpenResult> {
  const d = deps();
  return withRecordingGuard(d, () => newAdmitted(d, opts, hooks));
}

async function newAdmitted(d: CoreProjectSessionDeps, opts?: NewCoreProjectOptions, hooks?: CoreOpenHooks): Promise<CoreOpenResult> {
  stopBusyRetries();
  const name = opts?.name?.trim() || 'Untitled';
  const folder = opts?.folder ?? d.defaultProjectsFolder();
  const cloud = cloudSyncedReason(folder, d.homeDir());
  if (cloud) return { success: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: cloudCreateRefusal(cloud) };
  // The folder is created by establish.
  return track(
    establish(d, uniquePackagePath(folder, name), { create: true, name, ...(d.firstScene && !opts?.empty ? { scene: d.firstScene() } : {}) }, hooks).then(async (created) => {
      // Trial 1: the legacy New's default scene. It runs AFTER establish: adopt has already emitted the synthetic
      // projectLoaded, `project:switched` and the deck session, and the loading state is already cleared, so the
      // renderer may have read the project without its scene; the seed's own re-read (core-default-scene.ts `resync`)
      // brings it the scene.
      // Only this call's caller (the New IPC / tool) waits for the seed before it gets the result.
      if (created.success && d.seedNewProject && !opts?.empty) {
        try {
          await d.seedNewProject();
        } catch (err) {
          d.warn(`[CoreProject] the default scene of the new project failed (the project stands): ${message(err)}`);
        }
      }
      return created;
    })
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Save / save as
// ---------------------------------------------------------------------------------------------------------------

/** Explicit Save (doc 12 §2.2): one commit. `SAVE_NOTHING_TO_SAVE` is success. */
export async function saveCoreProject(): Promise<CoreSaveResult> {
  const d = deps();
  const cur = getCurrentCoreProject();
  if (!cur) return { success: false, errorCode: 'NO_PROJECT', error: 'No core project is open.' };
  // An engine that tries again is asked to: Save is the person's own "now".
  if (cur.readOnly && !writeIsRetried(cur)) {
    // S-572: why, and the way out when there may be one (Save As), in place of silence.
    const error = saveReadOnlyMessage(cur.readOnlyWhy, saveAsMayCopy(cur));
    console.warn(`[CoreProject] Save refused (read-only): ${error}`);
    return { success: false, errorCode: 'READ_ONLY', error };
  }
  // #606: the unsaved-changes mark is taken before the write, and cleared only by its success (D-872).
  const mark = documentSaveMark();
  const r = await d.client.save();
  // A completed write can belong to an earlier owner. Never clear the next song's dirty mark.
  assertCoreOperationCurrent();
  if (!r.ok) {
    // S-614 (S-588 S2): a refusal is told as one (the project stays writable), never as a write failure.
    const det = r.details;
    if (typeof det === 'object' && det !== null && (det as { refused?: unknown }).refused === true) {
      const code = typeof (det as { code?: unknown }).code === 'string' ? ((det as { code: string }).code) : null;
      const why = typeof (det as { why?: unknown }).why === 'string' ? ((det as { why: string }).why) : null;
      const error = saveRefusedMessage(code, why);
      console.warn(`[CoreProject] Save refused (${code ?? '?'}): ${why ?? ''}`);
      return { success: false, errorCode: r.errorCode, error, refused: true, code };
    }
    return { success: false, errorCode: r.errorCode, error: writeIsRetried(cur) ? saveReadOnlyMessage(cur.readOnlyWhy, saveAsMayCopy(cur)) : r.error };
  }
  markDocumentSaved(mark);
  return { success: true, projectId: cur.id, filePath: cur.path, nothingToSave: r.data.nothingToSave, ...tellSaveWarnings(d, r.data.warnings, 'Save') };
}

/**
 * #233 item 10 follow-up: Export (the core's `project.export {dest}`): the open package copied whole to `dest`, the
 * document staying open where it is. A save point: the core rebuilds stopped plugin edits first; its warnings are told
 * (log and toast) and returned (D-499). Readers may export (ADR 0002 A5).
 */
export async function exportCoreProject(dest: string): Promise<CoreSaveResult> {
  const d = deps();
  const cur = getCurrentCoreProject();
  if (!cur) return { success: false, errorCode: 'NO_PROJECT', error: 'No core project is open.' };
  if (!d.client.exportPackage) return { success: false, errorCode: 'METHOD_NOT_FOUND', error: 'The running engine cannot export a .sasproject project.' };
  const r = await d.client.exportPackage(dest);
  if (!r.ok) {
    const msg = r.errorCode === 'METHOD_NOT_FOUND' ? 'The running engine cannot export a .sasproject project.' : copyFailedMessage(r.error);
    return { success: false, errorCode: r.errorCode, error: msg };
  }
  d.log(`[CoreProject] Exported ${cur.path} to ${r.data.path}`);
  return { success: true, projectId: cur.id, filePath: r.data.path, ...tellSaveWarnings(d, r.data.warnings, 'Export') };
}

/** The words for a copy that could not be written. A full disk and a folder that may not be written are said as such; the engine's own text names its temporary files. */
export function copyFailedMessage(error: string, platform: NodeJS.Platform = process.platform): string {
  if (isDiskFullText(error)) return diskSpaceMessage('save this copy');
  if (platform === 'win32' && /\(os error (32|33)\)/.test(error)) {
    const file = /^clone (.+?) -> /.exec(error)?.[1];
    return `Nothing was saved: another program is using ${file ? `the project's file ${path.win32.basename(file)}` : 'a file of the project'}. Close the other program, a sync or backup program for example, or restart the computer. Then try again.`;
  }
  return isFolderClosedText(error, platform) ? 'Nothing was saved: you may not write to that folder. Choose another one.' : error;
}

/** The core serves a save-as only from a writable document or a failed upgrade commit (ADR 0006 C-8a). */
function saveAsAllowed(cur: CoreProjectState): boolean {
  if (!cur.readOnly) return true;
  if (!(cur.mode === 'readOnly' && (cur.readOnlyWhy ?? '').startsWith('upgradeCommitFailed'))) return false;
  // S-614 (S-574b ruling (a)): a REFUSED upgrade commit is refused again in the copy: Save As is no way out.
  return !cur.notices.some((n) => n.kind === 'upgradeCommitFailed' && isRefusal(n));
}

/**
 * S-572: whether a Save As may write a copy: the cases above, and a document read-only after a failed write, which
 * is ASKED of the core (l2-package 7642c50 refuses it, READ_ONLY; a core that copies the in-memory document out
 * serves it with no app change). The other read-only states (reader, recovery, a newer format) never are.
 */
function saveAsMayCopy(cur: CoreProjectState): boolean {
  return saveAsAllowed(cur) || isWriteFailedReadOnly(cur.mode, cur.readOnlyWhy);
}

/**
 * After a failed write: does this engine try again by itself? One that does says with the failure whether that is likely to
 * help. A drive that was pulled out answers like a bad one, so "no" decides the words only.
 */
const writeIsRetried = (cur: CoreProjectState): boolean =>
  isWriteFailedReadOnly(cur.mode, cur.readOnlyWhy) && typeof [...cur.notices].reverse().find((x) => x.kind === 'writeFailed')?.retryable === 'boolean';

/** The edits a failed write left in memory only (its notice's `unsaved`). */
function unsavedAfterWriteFailed(cur: CoreProjectState): number {
  const n = [...cur.notices].reverse().find((x) => x.kind === 'writeFailed');
  return n && Array.isArray(n.unsaved) ? n.unsaved.length : 0;
}

/**
 * S-572: the refusal of a Save As known before any dialog (no project, or a read-only state the core never copies),
 * or null when the dialog may be shown.
 */
export function coreSaveAsRefusal(): CoreSaveResult | null {
  const cur = getCurrentCoreProject();
  if (!cur) return { success: false, errorCode: 'NO_PROJECT', error: 'No core project is open.' };
  return saveAsMayCopy(cur) ? null : { success: false, errorCode: 'READ_ONLY', error: saveAsReadOnlyMessage(cur.readOnlyWhy) };
}

const numberOr = (v: unknown): number | null => (typeof v === 'number' ? v : null);

async function saveAsNow(d: CoreProjectSessionDeps, cur: CoreProjectState, target: string, replace: boolean, leaveOut: boolean, cancelToken?: string): Promise<CoreSaveResult> {
  const originalBinding = currentBindingRevision();
  const mark = documentSaveMark();
  d.document?.savingAs();
  const r = cancelToken ? await d.client.saveAs(target, replace, leaveOut, cancelToken) : leaveOut ? await d.client.saveAs(target, replace, true) : replace ? await d.client.saveAs(target, true) : await d.client.saveAs(target);
  if (!r.ok) {
    // No copy exists: re-arm the store's foreign-document check and checkpoint identity (savingAs cleared them).
    d.document?.saveAsRefused?.();
    const details = r.details !== null && typeof r.details === 'object' ? (r.details as Record<string, unknown>) : {};
    const retryable = details.retryable === true ? { retryable: true as const } : {};
    if (r.errorCode === 'SAVE_AS_SOUNDS_MISSING') {
      const missing = lostFilesOf(details.missing);
      return { success: false, errorCode: r.errorCode, error: lostFilesMessage(missing), missing };
    }
    const replaceWords = saveAsReplaceRefusalMessage(r.errorCode, r.details);
    const msg =
      replaceWords !== null
        ? replaceWords
        : r.errorCode === 'SAVE_AS_EXISTS'
        ? 'A project with that name already exists there.'
        : r.errorCode === 'SAVE_AS_CANCELLED'
        ? 'Nothing was saved: Save As was cancelled.'
        : r.errorCode === 'SAVE_AS_TIMEOUT'
        ? 'Nothing was saved: the drive stopped taking or giving data for ten minutes. Check that it is connected, then try again.'
        : r.errorCode === 'SAVE_AS_NO_SPACE'
        ? diskSpaceMessage('save this copy', numberOr(details.neededBytes), numberOr(details.freeBytes))
        : r.errorCode === 'READ_ONLY'
          ? isWriteFailedReadOnly(cur.mode, cur.readOnlyWhy)
            ? saveAsAfterWriteFailedMessage(cur.readOnlyWhy, unsavedAfterWriteFailed(cur))
            : saveAsReadOnlyMessage(cur.readOnlyWhy)
          : r.errorCode === 'METHOD_NOT_FOUND'
            ? 'The running engine cannot Save As a .sasproject project.'
            : r.errorCode === 'PROJECT_CLOUD_SYNCED'
              ? cloudSaveRefusal(null)
              : (isDriveGoneText(r.error, process.platform) || mayBeDriveGoneText(r.error, process.platform)) && await projectFolderAway(cur.path)
                ? 'Nothing was saved: the drive or folder with this project is not there, and a copy is made of its files too. Connect the drive again, or put the folder back where it was, then try again.'
                : r.errorCode === 'FILE_HELD'
                  ? 'Nothing was saved: another program is using a file of the project. Close the other program, a sync or backup program for example, then try again.'
                  : r.errorCode === 'FILE_UNREADABLE'
                    ? 'Nothing was saved: a file of the project could not be read just now. Try again in a moment.'
                    : copyFailedMessage(r.error);
    return { success: false, errorCode: r.errorCode, error: msg, ...retryable };
  }
  const newPath = canonicalPackagePath(r.data.path);
  // S7: the project may have been closed while the copy ran; the copy stands, but nothing is re-pointed at it.
  const sourceChanged = () => originalBinding !== currentBindingRevision() || getCurrentCoreProject()?.id !== cur.id;
  const detachedCopy = { success: false, errorCode: 'PROJECT_CHANGED', error: `The project changed while Save As ran. The copy is at ${newPath}.`, filePath: newPath };
  if (sourceChanged()) return detachedCopy;
  const newId = coreProjectId(newPath);
  // One snapshot read for both the head and the read model (red team N4).
  const full = d.document && d.client.snapshot ? await d.client.snapshot() : null;
  const head = full ? (full.ok ? { ok: true as const, data: full.data.head } : full) : await d.client.snapshotHead();
  if (sourceChanged()) return detachedCopy;
  const patch: Partial<CoreProjectState> = {
    id: newId,
    path: newPath,
    uuid: r.data.projectId,
    committed: r.data.committed,
    // The source identity cannot authorize a cloud push for the new document.
    identity: r.data.identity ?? null,
    // S-516: the copy's own trash/ (what the core copied, if anything).
    setAside: readSetAsideOf(d, newPath),
  };
  if (head.ok) {
    patch.mode = head.data.mode;
    patch.readOnly = head.data.readOnly !== null || head.data.mode !== 'readWrite';
    patch.readOnlyWhy = head.data.readOnly;
    patch.name = head.data.project.name;
    patch.tempo = head.data.project.tempo;
    // S-496 (D32): the copy's identity (the snapshot's, read after the move).
    if (head.data.identity !== undefined) patch.identity = head.data.identity;
    // S3: the copy is writable: the read-only notices of the source no longer describe it. Taken from the LIVE state
    // (anything that arrived during the copy that is not a read-only notice is kept; a read-only one would show in
    // the snapshot's mode, which says writable here).
    const live = getCurrentCoreProject() ?? cur;
    // S-614: the copy's commit landed, so a refusal of the source is over too (COMMIT_CLEARED_NOTICE_KINDS).
    if (!patch.readOnly) patch.notices = live.notices.filter((n) => !READ_ONLY_NOTICE_KINDS.has(n.kind) && !COMMIT_CLEARED_NOTICE_KINDS.has(n.kind));
  }
  const next = updateCurrentCoreProject(patch);
  if (head.ok) applySnapshotPlayback(d, head.data);
  // S-731 (ruling 2): the song's action-log queue follows the open document onto the copy.
  notifyCoreProjectMoved(newId);
  const bindingRevision = currentBindingRevision();
  try {
    const lib = d.library();
    lib.refreshFromPackage(cur.path, { onlyIfPresent: true });
    lib.recordOpened(newPath, { uuid: r.data.projectId, name: next?.name ?? cur.name, tempo: next?.tempo ?? cur.tempo }, d.now().toISOString());
  } catch (err) {
    d.warn(`[CoreProject] library index write at Save As failed: ${message(err)}`);
  }
  d.document?.movedTo(newId, full?.ok ? full.data.raw : undefined);
  // S-496 (§8.2): the copy is a new cloud document: it starts with no cloud sync state (the source keeps its own).
  if (r.data.projectId !== cur.uuid) freshDocumentId(d, r.data.projectId, newPath, { uuid: cur.uuid, folder: cur.path });
  d.applyBinding({ projectId: newId, projectName: next?.name ?? cur.name, path: newPath });
  adoptSavedCopy(newId, mark);
  d.emitSwitched(newId, true);
  return {
    success: true, projectId: newId, bindingRevision, filePath: newPath,
    ...(r.data.replaced ? { replaced: true as const } : {}),
    ...tellSaveWarnings(d, r.data.warnings, 'Save As'),
    ...tellCopyMadeOfOpenSong(d, r.data),
  };
}

/**
 * Save As (doc 12 §2.2; core ask C-7 `project.saveAs`): the core copies the package and moves the document to the
 * copy, which is a new project (a new uuid). The source keeps its index row; the copy gets one; the open project's
 * id (its path) changes, so `project:switched` is emitted with the new id. Tracked as a transition (S7): the quit
 * waits for it, and the IPC handler runs it under the project-transition guard.
 */
export async function saveCoreProjectAs(targetPath: string, opts: SaveAsOptions = {}): Promise<CoreSaveResult> {
  const d = deps();
  return withRecordingGuard(d, () => saveAsAdmitted(d, targetPath, opts.replace === true, opts.leaveOut === true, opts.cancelToken));
}

/**
 * `replace: true` (ADR 0006 C-7 amendment 3): the copy may take the name of an existing project, which is deleted
 * after the copy is open there. The one path for the project menu and for the `project_save_as` tool. The caller
 * answers for the word: the menu passes it only when the user confirmed that exact final path (the OS dialog's own
 * question, or the app's when it appended the extension), a tool only when its caller wrote `replace: true`.
 */
export interface SaveAsOptions {
  replace?: boolean;
  /** Save without the files that are gone: only after a refusal that named them (`missing`), on the user's or the caller's word. */
  leaveOut?: boolean;
  /** Names this copy, for its progress and its end (save-as-copy.ts). */
  cancelToken?: string;
}

async function saveAsAdmitted(d: CoreProjectSessionDeps, targetPath: string, replace: boolean, leaveOut: boolean, cancelToken?: string): Promise<CoreSaveResult> {
  stopBusyRetries();
  const cur = getCurrentCoreProject();
  if (!cur) return { success: false, errorCode: 'NO_PROJECT', error: 'No core project is open.' };
  if (!isSasprojectPath(targetPath)) {
    return { success: false, errorCode: 'NOT_A_PACKAGE', error: `Save As needs a name ending in .${SASPROJECT_EXTENSION}.` };
  }
  if (!saveAsMayCopy(cur)) return { success: false, errorCode: 'READ_ONLY', error: saveAsReadOnlyMessage(cur.readOnlyWhy) };
  const cloud = cloudSyncedReason(targetPath, d.homeDir());
  if (cloud) return { success: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: cloudSaveRefusal(cloud) };
  const inside = insideStudioRefusal(targetPath, 'A project');
  if (inside) return { success: false, errorCode: 'PROJECT_FOLDER', error: inside };
  return track(saveAsNow(d, cur, path.resolve(targetPath), replace, leaveOut, cancelToken));
}

/**
 * The legacy open's first step, once the legacy project is known to exist: D-672, a legacy project is refused (no
 * converter ships, and the core is the only engine). A 0-await check: nothing is closed or changed.
 */
export async function prepareLegacyOpen(): Promise<{ ok: true } | { ok: false; error: string; errorCode: string }> {
  // S-550 (G5, C12): while a copy is being made, every legacy open is refused, before anything else (a 0-await check).
  const converting = legacyOpenRefusal();
  if (converting) return converting;
  return { ok: false, errorCode: LEGACY_PROJECT_REFUSED_CODE, error: REFUSE_LEGACY_IN_CORE_ONLY };
}

/**
 * Remove a core project from the list (the library row only; the folder is never touched). D-691: the path is
 * remembered so the next run's library rebuild does not list it again; opening the folder again brings it back.
 */
export function removeCoreProjectFromList(packagePath: string): { success: boolean; error?: string } {
  try {
    const d = deps();
    d.library().removeAndRemember(packagePath, d.now().toISOString());
    return { success: true };
  } catch (err) {
    return { success: false, error: message(err) };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The merged project list (doc 12 §2.5)
// ---------------------------------------------------------------------------------------------------------------

export interface LegacyListEntry {
  id: string;
  name: string;
  boundProjectPath: string;
  updatedAt: string;
  fileExists: boolean;
}

export interface MergedListEntry extends LegacyListEntry {
  kind: 'legacy' | 'core';
  /** False when this mode cannot open it (a legacy project under `core-only`). */
  openable: boolean;
  /** Why it cannot be opened, when `openable` is false. */
  refusal?: string;
  /**
   * Legacy rows only: the `Legacy engine` chip beside the refused row. S-906 (Steve 2026-11-25: "there is no
   * distinction, remove labels around 'new'"): core rows carry no chip.
   */
  engineLabel?: string;
  engineTooltip?: string;
  /** Core only: the package uuid, and true when another listed package holds the same uuid. */
  uuid?: string;
  duplicateUuid?: boolean;
}

/** SQLite `datetime('now')` ("YYYY-MM-DD HH:MM:SS", UTC) and ISO strings, as epoch ms for sorting. */
export function listTimestampMs(value: string | null | undefined): number {
  if (!value) return 0;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function coreRowTimestamp(row: LibraryProjectRow): string {
  const a = listTimestampMs(row.updatedAt);
  const b = listTimestampMs(row.lastOpened);
  return (b > a ? row.lastOpened : row.updatedAt) ?? row.lastOpened ?? '';
}

/** The names more than one row carries. */
function sharedNames(rows: readonly Pick<LibraryProjectRow, 'name'>[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const { name } of rows) (seen.has(name) ? shared : seen).add(name);
  return shared;
}

/**
 * #584: an exported copy (or a Save As copy) carries its source's name in its project.json, so two rows would read
 * the same. A name more than one listed package carries is shown with the package's folder name beside it, unless
 * the folder is named for the project: the original stays "Song", its export "Song (Song export)".
 */
export function listedCoreName(row: Pick<LibraryProjectRow, 'name' | 'path'>, shared: ReadonlySet<string>): string {
  if (!shared.has(row.name)) return row.name;
  const folder = sasprojectFolderName(row.path);
  return folder === row.name ? row.name : `${row.name} (${folder})`;
}

/** Both kinds, newest first (doc 12 §2.5). Pure over its inputs: `packageExists` decides `fileExists` for a core row. */
export function mergeProjectLists(
  legacy: readonly LegacyListEntry[],
  core: readonly LibraryProjectRow[],
  packageExists: (packagePath: string) => boolean
): MergedListEntry[] {
  // Re-read N6: of the packages sharing a uuid, the earliest (by commit time, then path) is the original; the chip goes
  // on the others only.
  const original = new Map<string, LibraryProjectRow>();
  for (const r of core) {
    const o = original.get(r.uuid);
    const key = (x: LibraryProjectRow): [number, string] => [listTimestampMs(x.updatedAt) || Number.MAX_SAFE_INTEGER, x.path];
    if (!o || key(r)[0] < key(o)[0] || (key(r)[0] === key(o)[0] && key(r)[1] < key(o)[1])) original.set(r.uuid, r);
  }
  const legacyEntries: MergedListEntry[] = legacy.map((p) => ({
    ...p,
    kind: 'legacy',
    openable: false,
    refusal: REFUSE_LEGACY_IN_CORE_ONLY,
    engineLabel: LEGACY_ENGINE_LABEL,
    engineTooltip: LEGACY_ENGINE_TOOLTIP,
  }));
  const names = sharedNames(core);
  const labelled = core.map((row) => ({ row, name: listedCoreName(row, names) }));
  const sharedLabels = sharedNames(labelled);
  const coreEntries: MergedListEntry[] = labelled.map(({ row: r, name }) => ({
    id: coreProjectId(r.path),
    // An export can keep its source's filename in a different directory.
    name: sharedLabels.has(name) ? `${name} (${path.dirname(r.path)})` : name,
    boundProjectPath: r.path,
    updatedAt: coreRowTimestamp(r),
    fileExists: packageExists(r.path),
    kind: 'core',
    openable: true,
    uuid: r.uuid,
    ...(original.get(r.uuid) !== r ? { duplicateUuid: true } : {}),
  }));
  return [...coreEntries, ...legacyEntries].sort((a, b) => listTimestampMs(b.updatedAt) - listTimestampMs(a.updatedAt));
}

/** True when the folder holds a package manifest (a cheap existence check, no read). */
export function corePackageExists(packagePath: string): boolean {
  return fs.existsSync(path.join(packagePath, 'manifest.json'));
}

/**
 * The merged list for the open mode (the caller supplies today's legacy list unchanged). It answers from the index as
 * it is. The first list of a run then schedules one rebuild from the default folder AFTER the answer (re-read S-E: never
 * on the IPC handler's path), so packages copied in from Finder or another machine appear; `notifyLibraryChanged` lets
 * the list reload when the rebuild changed anything.
 */
export function listCoreAwareProjects(legacy: readonly LegacyListEntry[]): MergedListEntry[] {
  const d = deps();
  let core: LibraryProjectRow[] = [];
  try {
    const lib = d.library();
    if (!rebuiltThisRun) {
      rebuiltThisRun = true;
      setTimeout(() => {
        try {
          const before = lib.dump();
          const report = lib.rebuild([d.defaultProjectsFolder()]);
          if (report.unreadable.length > 0) {
            d.warn(`[CoreProject] library rebuild: ${report.unreadable.length} unreadable package(s): ${report.unreadable.map((u) => u.path).join(', ')}`);
          }
          if (lib.dump() !== before) d.notifyLibraryChanged?.();
        } catch (err) {
          d.warn(`[CoreProject] library rebuild failed: ${message(err)}`);
        }
      }, 0);
    }
    core = lib.list();
  } catch (err) {
    d.warn(`[CoreProject] library index unavailable (listing legacy projects only): ${message(err)}`);
  }
  return mergeProjectLists(legacy, core, corePackageExists);
}

// ---------------------------------------------------------------------------------------------------------------
// The binding state the renderer polls (binding:getState) while a core project is open
// ---------------------------------------------------------------------------------------------------------------

import { playbackOwnerId } from './core-project-state';

export interface CoreBindingState {
  success: true;
  state: 'BOUND_CONNECTED' | 'BOUND_DISCONNECTED';
  boundProject: {
    playbackOwner: number;
    projectId: string;
    bindingRevision: string;
    projectName: string;
    /** The open `.sasproject` package. */
    path: string;
    documentId: string;
    kind: 'core';
    readOnly: boolean;
    banner: CoreProjectBanner | null;
    /**
     * S-533 (+ S-530): the header's line for what plays differently from the document now (a plugin bypassed or
     * silent, sampler zones silent live); null: everything plays as saved.
     */
    playback: CoreProjectBanner | null;
    /**
     * S-533 (core ADR 0005 amendment S-533): the plugin host's line when it is down or restarting (the words of
     * services/core-plugin-host.ts; `restartHelps`: the header offers Restart); null: it runs, or nothing is known.
     */
    pluginHost: { severity: 'error' | 'warning' | 'info'; title: string; message: string; restartHelps: boolean } | null;
    /** S-496 (S-493): the identity state and its display row (null row: nothing to show). */
    identity: { state: string; why: string | null } | null;
    identityRow: IdentityRow | null;
    /**
     * S-516 (N-c NC8, D-400): the set-aside edits kept in the package's trash until the user empties it, and their
     * words; null: none.
     */
    setAside: (CoreSetAsideSummary & { text: string }) | null;
    /**
     * S-527 (D-400): the project menu's "Empty set-aside edits…" (null: not offered: nothing set aside and no
     * `trashLarge` notice). `available` is false on a read-only document (the core refuses it).
     */
    emptyTrash: CoreEmptyTrashOffer | null;
  };
  /** The engine process runs. */
  engineConnected: boolean;
  canOperate: boolean;
  requiredAction: 'none' | 'connect-engine';
}

// ---------------------------------------------------------------------------------------------------------------
// S-527: "Empty set-aside edits" (project.emptyTrash; Steve, D-400: only on the user's explicit action)
// ---------------------------------------------------------------------------------------------------------------

export interface CoreEmptyTrashOffer {
  available: boolean;
  /** What the menu item's tooltip says. */
  text: string;
}

/** Whether the project menu offers emptying the trash, and its words. Pure. */
export function coreEmptyTrashOffer(cur: CoreProjectState): CoreEmptyTrashOffer | null {
  const large = [...cur.notices].reverse().find((n) => n.kind === 'trashLarge');
  if (!cur.setAside && !large) return null;
  const said = setAsideText(cur.setAside) ?? `This project's trash holds ${trashSizeText(typeof large?.bytes === 'number' ? large.bytes : 0)}.`;
  return { available: !cur.readOnly, text: cur.readOnly ? `${said} The project is read-only, so the trash can't be emptied.` : said };
}

export interface CoreEmptyTrashOutcome {
  success: boolean;
  /** The user declined the confirm: nothing was sent. */
  cancelled?: boolean;
  files?: number;
  bytes?: number;
  errorCode?: string;
  userMessage: string;
}

export interface CoreEmptyTrashQuestion {
  message: string;
  detail: string;
  confirmLabel: string;
}

export interface EmptyCoreProjectTrashOptions {
  readTrash?: (packagePath: string) => CoreTrashTotals | null;
  readSetAside?: (packagePath: string) => CoreSetAsideSummary | null;
}

/**
 * The user's "Empty set-aside edits…": the confirm names what goes (files and bytes); only a yes sends the core's
 * `project.emptyTrash {confirm: true}`. Afterwards the set-aside count is read again and the `trashLarge` notices are
 * dropped (the core re-arms them). Every refusal is in words. Legacy projects never reach this: with no core
 * project open it answers NO_PROJECT without a call.
 */
export async function emptyCoreProjectTrash(
  confirm: (q: CoreEmptyTrashQuestion) => Promise<boolean>,
  opts: EmptyCoreProjectTrashOptions = {}
): Promise<CoreEmptyTrashOutcome> {
  const readTrash = opts.readTrash ?? readCoreTrashTotals;
  const readSetAside = opts.readSetAside ?? readCoreSetAside;
  const cur = getCurrentCoreProject();
  if (!cur) return { success: false, errorCode: 'NO_PROJECT', userMessage: 'Only a project made with the new engine has set-aside edits to empty.' };
  if (cur.readOnly) return { success: false, errorCode: 'READ_ONLY', userMessage: emptyTrashRefusalText('READ_ONLY', 'read-only', { why: cur.readOnlyWhy ?? undefined }) };
  const totals = readTrash(cur.path);
  if (totals === null || totals.files === 0) {
    clearTrashState(cur.id, readSetAside);
    return { success: true, files: 0, bytes: 0, userMessage: emptyTrashDoneText(0, 0) };
  }
  const yes = await confirm(emptyTrashQuestion(totals, cur.setAside ? { ...cur.setAside } : readSetAside(cur.path)));
  if (!yes) return { success: false, cancelled: true, userMessage: 'Nothing was deleted.' };
  // The confirm is modal but not instant: the project may have switched or closed meanwhile.
  if (getCurrentCoreProject()?.id !== cur.id) {
    return { success: false, errorCode: 'PROJECT_CHANGED', userMessage: 'The project changed while you were deciding; nothing was deleted.' };
  }
  const r = await coreAppDataClient().emptyTrash();
  if (!r.ok) {
    return { success: false, errorCode: r.errorCode, userMessage: emptyTrashRefusalText(r.errorCode, r.error, r.details) };
  }
  clearTrashState(cur.id, readSetAside);
  return { success: true, files: r.data.files, bytes: r.data.bytes, userMessage: emptyTrashDoneText(r.data.files, r.data.bytes) };
}

/** After an empty: the set-aside count read again, the `trashLarge` notices dropped (only for the same project). */
function clearTrashState(projectId: string, readSetAside: (packagePath: string) => CoreSetAsideSummary | null): void {
  const now = getCurrentCoreProject();
  if (!now || now.id !== projectId) return;
  let setAside: CoreSetAsideSummary | null = null;
  try {
    setAside = readSetAside(now.path);
  } catch {
    setAside = null;
  }
  updateCurrentCoreProject({ setAside, notices: now.notices.filter((n) => n.kind !== 'trashLarge') });
}

/** S-614 (D-499 headless): one held notice with the words the UI shows for it (null words: none shown). */
export interface CoreNoticeStatus {
  kind: string;
  notice: CoreProjectNotice;
  banner: CoreProjectBanner | null;
}

/**
 * S-614 (D-499: "Signals & Sorcery must be able to operate 100% headless for 100% of functionality"): the open core
 * project's state as an agent reads it (project_get_status on a core project): the same banner, notices and words the
 * UI shows, the refusal in force, and the last close that did not save. No engine query, no DB read.
 */
export function coreProjectStatus(cur: CoreProjectState): Record<string, unknown> {
  const refusal = [...cur.notices].reverse().find((n) => n.kind === 'commitRefused');
  // S-675 (D-499): the held playback issues (a plugin bypassed or silent, silent zones or files) in the words of the
  // project header's line (binding:getState's `playback`) and each issue's own banner: an agent sees what the UI shows.
  const issues = liveIssues(configuredDeps, cur.playbackIssues ?? []);
  return {
    bound: true,
    kind: 'core',
    projectId: cur.id,
    projectName: cur.name,
    path: cur.path,
    mode: cur.mode,
    readOnly: cur.readOnly,
    readOnlyWhy: cur.readOnlyWhy,
    saveAsAllowed: saveAsMayCopy(cur),
    banner: stickyBanner(cur.mode, cur.readOnlyWhy, cur.notices),
    refused: refusal
      ? { code: refusal.code ?? null, path: refusal.path ?? null, why: refusal.why ?? null, unsavedCount: refusal.unsavedCount ?? null, banner: noticeBanner(refusal) }
      : null,
    notices: cur.notices.map((n): CoreNoticeStatus => ({ kind: n.kind, notice: n, banner: noticeBanner(n) })),
    playback: {
      summary: playbackSummary(issues),
      issues: issues.map((i) => ({ kind: i.kind, slotIds: [...i.slotIds], banner: i.banner })),
    },
    // S-761 (D-499): the last burst of each one-off playback event (a bus effect edit dropped, bus effects still
    // loading), in the words the UI toasted.
    playbackEvents: (cur.playbackEvents ?? []).map((e) => ({ kind: e.kind, count: e.count, at: e.at, banner: e.banner, last: e.last })),
    setAside: cur.setAside ? { ...cur.setAside, text: setAsideText(cur.setAside) ?? '' } : null,
    lastClose: null,
    ...closeStatusFields(),
  };
}

/** S-533: the header's plugin host line from the last known state (null: nothing to show). */
function pluginHostLine(): CoreBindingState['boundProject']['pluginHost'] {
  const v = currentPluginHostView();
  if (!v || !v.severity || !v.title || !v.message) return null;
  return { severity: v.severity, title: v.title, message: v.message, restartHelps: v.state === 'down' && v.restartHelps };
}

/** binding:getState's answer for the open core project (no engine query, no DB read). */
export function coreBindingState(cur: CoreProjectState, engineRunning: boolean): CoreBindingState {
  const documentId = effectiveDocumentId(cur);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { activeCoreDocument } = require('./core-document-runtime') as typeof import('./core-document-runtime');
  const active = activeCoreDocument();
  const session = active?.state.id === cur.id ? active.store.getPlaybackSession() : null;
  return {
    success: true,
    state: engineRunning ? 'BOUND_CONNECTED' : 'BOUND_DISCONNECTED',
    boundProject: {
      playbackOwner: session ? playbackOwnerId(session) : 0,
      projectId: cur.id,
      bindingRevision: currentBindingRevision(),
      projectName: cur.name,
      path: cur.path,
      documentId,
      kind: 'core',
      readOnly: cur.readOnly,
      banner: stickyBanner(cur.mode, cur.readOnlyWhy, cur.notices),
      playback: playbackSummary(liveIssues(configuredDeps, cur.playbackIssues ?? [])),
      pluginHost: pluginHostLine(),
      identity: cur.identity ? { state: cur.identity.state, why: cur.identity.why } : null,
      identityRow: coreIdentityRowFor(cur),
      setAside: cur.setAside ? { ...cur.setAside, text: setAsideText(cur.setAside) ?? '' } : null,
      emptyTrash: coreEmptyTrashOffer(cur),
    },
    engineConnected: engineRunning,
    canOperate: engineRunning,
    requiredAction: engineRunning ? 'none' : 'connect-engine',
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The app's deps (lazy imports: none of this loads until a core entry point is called)
// ---------------------------------------------------------------------------------------------------------------

/**
 * `~/Music/Signals and Sorcery/New engine/` (doc 12 §6 Q3: `~/Documents` may be iCloud-synced, which the core refuses;
 * U3 / D-7 of the trial path: the folder says which engine its projects need).
 */
export function defaultCoreProjectsFolder(): string {
  return path.join(os.homedir(), 'Music', 'Signals and Sorcery', NEW_ENGINE_FOLDER_NAME);
}

export async function emitCoreSwitch(projectId: string, dirtyStateHandled?: true): Promise<void> {
  // A close and reopen can reuse the same id while the imports are pending.
  const revision = currentBindingRevision();
  const ownsBinding = () => revision === currentBindingRevision() && getCurrentCoreProject()?.id === projectId;
  const [{ DomainEventBus }, { makeDomainEvent }, { runUserIntent, userEventOptions }] = await Promise.all([
    import('./domain-event-bus'),
    import('../../shared/types/domain-events'),
    import('./user-intent'),
  ]);
  if (!ownsBinding()) return;
  await runUserIntent('project:switched', { projectId }, () => {
    if (!ownsBinding()) return;
    DomainEventBus.getInstance().emit(makeDomainEvent('project:switched', {
      projectId, ...(dirtyStateHandled ? { dirtyStateHandled } : {}),
    }, userEventOptions()));
  });
}

export function defaultCoreProjectSessionDeps(): CoreProjectSessionDeps {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { engineCoreProjectClient } = require('./core-project-client') as typeof import('./core-project-client');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { coreDocumentHooksFor } = require('./core-document-runtime') as typeof import('./core-document-runtime');
  const client = engineCoreProjectClient();
  // S-496 (S6): the panel host's core data methods (S-497's port) store through S6's panel-data storage.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  (require('./core-panel-data-storage') as typeof import('./core-panel-data-storage')).installCorePanelDataPort();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const binding = (): typeof import('../../music-engine/services/project-binding-service').projectBindingService => (require('../../music-engine/services/project-binding-service') as typeof import('../../music-engine/services/project-binding-service')).projectBindingService;
  return {
    client,
    reserveRecordingProjectChange: () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { reserveRecordingProjectChange } = require('./core-recording-store') as typeof import('./core-recording-store');
      return reserveRecordingProjectChange();
    },
    document: coreDocumentHooksFor(client),
    sceneName: (sceneId: string): string | null => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { activeCoreDocument } = require('./core-document-runtime') as typeof import('./core-document-runtime');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { coreScenes } = require('./core-document') as typeof import('./core-document');
      const active = activeCoreDocument();
      return active ? (coreScenes(active.doc.project).find((p) => p.scene.id === sceneId)?.scene.name ?? null) : null;
    },
    noticeNames: (): CoreNoticeNames | null => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { activeCoreDocument } = require('./core-document-runtime') as typeof import('./core-document-runtime');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { coreNoticeNames } = require('./core-notice-names') as typeof import('./core-notice-names');
      const active = activeCoreDocument();
      return active ? coreNoticeNames(active.doc.project) : null;
    },
    readSetAside: readCoreSetAside,
    library: (): LibraryIndex => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getLibraryIndex } = require('../library/library-index') as typeof import('../library/library-index');
      return getLibraryIndex();
    },
    cleanupForSwitch: async (): Promise<void> => {
      const { cleanupForProjectSwitch } = await import('./project-switch-service');
      await cleanupForProjectSwitch();
    },
    applyBinding: (info: CoreBindingInfo | null): void => {
      const svc = binding();
      // In memory only (Trial 1: the outgoing legacy project is released). resolveBoundProject() answers null while a
      // core project is open or opening (its own isCoreProjectOpenOrOpening() guard, B1). S-591C step 3: the legacy
      // setCurrentProject, its switch target and the retired store's binding_locked row are gone.
      svc.releaseForCoreProject(info ? info.projectId : CORE_BINDING_SENTINEL);
    },
    emitSwitched: (projectId, dirtyStateHandled) => { void emitCoreSwitch(projectId, dirtyStateHandled); },
    emitProjectLoaded: (): void => {
      void import('../../audio-engine/engine-client').then(({ emitSyntheticEngineEvent }) =>
        emitSyntheticEngineEvent({ eventName: 'projectLoaded', params: {} })
      );
    },
    notifyLibraryChanged: (): void => {
      void import('electron').then(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('library:changed');
      });
    },
    toast: (t: CoreSessionToast): void => {
      void import('../toast-helper').then(({ showToast }) => showToast(t));
    },
    defaultProjectsFolder: defaultCoreProjectsFolder,
    ask: async (q): Promise<number> => {
      // Rework S8: no visible window never shows a dialog (NN2: callers say whether a person is waiting); 120 s
      // unanswered is -1.
      const { BrowserWindow, dialog } = await import('electron');
      const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((w) => !w.isDestroyed() && w.isVisible()) ?? null;
      if (!win) return -1;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), CORE_QUESTION_TIMEOUT_MS);
      try {
        const r = await dialog.showMessageBox(win, {
          type: 'question',
          title: q.title,
          message: q.message,
          ...(q.detail ? { detail: q.detail } : {}),
          buttons: q.buttons,
          defaultId: 0,
          cancelId: q.buttons.length - 1,
          noLink: true,
          signal: abort.signal,
        });
        return abort.signal.aborted ? -1 : r.response;
      } finally {
        clearTimeout(timer);
      }
    },
    interactive: (): boolean => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { BrowserWindow } = require('electron') as typeof import('electron');
      return BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isVisible());
    },
    freshDocumentId: (documentId: string): void => {
      onFreshCoreDocumentId(documentId);
      // S-502 (§8.2): a fresh id starts with nothing in flight either.
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        (require('./core-arrangement-remote') as typeof import('./core-arrangement-remote')).dropInFlightForFreshDocumentId(documentId);
      } catch (err) {
        console.warn(`[CoreProject] could not drop the in-flight arrangement chunks of ${documentId}: ${message(err)}`);
      }
    },
    copiedProject: (from, to): void => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      void (require('./song-transition-files') as typeof import('./song-transition-files')).copyTransitions(from, to).catch((err: unknown) => console.warn(`[CoreProject] the copy ${to.uuid} begins without its transitions: ${message(err)}`));
    },
    intentSession: (kind: 'opened'): void => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require('./core-intent-inflight') as typeof import('./core-intent-inflight')).onCoreIntentSession(kind);
    },
    announceDeckSession: (): void => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { activeCoreDocument } = require('./core-document-runtime') as typeof import('./core-document-runtime');
      const doc = activeCoreDocument()?.doc;
      if (!doc) return;
      void import('electron').then(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) {
          if (w.isDestroyed()) continue;
          for (const deckId of ['loop-a', 'loop-b'] as const) {
            // The renderer's DeckContext reads `muted` from this channel (engine-state-manager.ts's broadcast shape).
            w.webContents.send('engine:deckStateChanged', { deckId, property: 'muted', value: doc.session.decks[deckId].muted });
          }
        }
      });
    },
    firstScene: () => newProjectScene(randomUUID(), Math.random),
    seedNewProject: async (): Promise<void> => {
      const [{ seedCoreDefaultScene }, runtime, { submitCoreIntents }, { getSharedEngine }] = await Promise.all([
        import('./core-default-scene'),
        import('./core-document-runtime'),
        import('./core-write-context'),
        import('../../audio-engine/engine-client'),
      ]);
      await seedCoreDefaultScene({
        document: () => runtime.activeCoreDocument()?.doc ?? null,
        submit: (intents, opts) => submitCoreIntents(intents, opts),
        activate: async (sceneId: string): Promise<{ ok: boolean; error?: string }> => {
          const r = await (await getSharedEngine()).activateScene(sceneId);
          if (!r.ok) return { ok: false, error: r.error };
          // The core answers `{success: false}` (not an error) for a scene it does not hold (session.rs).
          const data = r.data as unknown;
          const refused = typeof data === 'object' && data !== null && (data as { success?: unknown }).success === false;
          return refused ? { ok: false, error: 'the core does not hold the scene' } : { ok: true };
        },
        resync: async (): Promise<void> => {
          const store = runtime.peekCoreDocumentStore();
          if (store?.getDocument()) await store.resync();
        },
        newId: () => randomUUID(),
        random: () => Math.random(),
        log: (m: string): void => console.log(m),
        warn: (m: string): void => console.warn(m),
      });
    },
    arrangementSession: (kind: 'opened' | 'closed', state?: CoreProjectState): void => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require('./core-arrangement-doc') as typeof import('./core-arrangement-doc')).onCoreArrangementSession(kind, state);
    },
    deferBusyRetry: (): boolean => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { RunRecorder } = require('./run-recorder') as typeof import('./run-recorder');
        if (RunRecorder.getInstance().openRunIds().length > 0) return true;
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getEngineStateManager } = require('./engine-state-manager') as typeof import('./engine-state-manager');
        const st = getEngineStateManager().getState() as unknown as { decks?: Record<string, { playing?: boolean }>; transport?: { playing?: boolean } };
        return st.transport?.playing === true || Object.values(st.decks ?? {}).some((x) => x.playing === true);
      } catch {
        return false;
      }
    },
    homeDir: (): string => os.homedir(),
    now: (): Date => new Date(),
    log: (m: string): void => console.log(m),
    warn: (m: string): void => console.warn(m),
  };
}
