/**
 * S-483 (doc 12 §2.2): the open core project, as a leaf module with no imports of its own, so the legacy save paths
 * (`debounced-project-save.ts`, `save-prompt-service.ts`, the quit wiring) can ask "is a core project open?" without
 * pulling the session (and the engine client) into their module graph.
 *
 * Only `core-project-session.ts` writes it. With the engine flag off nothing ever writes it, so every reader sees
 * `null` / `false` and the legacy path is unchanged.
 */

import type { CoreIdentity } from './core-identity';
import { isEngineNotice, type CorePlaybackEvent, type CorePlaybackIssue } from './core-playback-notices';

/** The core's document mode (`project.open` / `project.snapshot` `mode`, control.rs `mode_name`). */
export type CoreDocumentMode = 'readWrite' | 'recovery' | 'reader' | 'readOnly';

/** One `event.projectNotice` (or an entry of `project.open`'s `notices`), kept as the core sent it. */
export interface CoreProjectNotice {
  kind: string;
  [key: string]: unknown;
}

export interface CoreProjectState {
  /** `core:<path>` (shared/types/project-ref.ts). */
  id: string;
  /** The package folder. */
  path: string;
  /** `project.json`'s `id` (the core mints it). */
  uuid: string;
  name: string;
  tempo: number | null;
  /**
   * S-496 (D32, S-488): the identity block of the last open / save-as / snapshot / resolveIdentity reply, or null when
   * the core sent none (a core before D32). The cloud documentId is `uuid` (D-350); there is no push unless this is
   * `ok` (core-identity.ts; a type-only import, so this module still loads nothing). Absent reads as null.
   */
  identity?: CoreIdentity | null;
  mode: CoreDocumentMode;
  /** True for every mode but `readWrite`: every write path refuses up front. */
  readOnly: boolean;
  /** The core's `readOnly` reason when it gave one (e.g. `upgradeCommitFailed`). */
  readOnlyWhy: string | null;
  /** The intent seq after the open, and the last committed generation / seq. */
  seq: number;
  /**
   * S-504 (D31 B2): the open's epoch read with `seq` (the snapshot's, else the open reply's), or null/absent when the
   * core sent none (a core before track B).
   */
  openEpoch?: string | null;
  committed: { generation: number; lastSeq: number };
  /** Notices from the open's reply and every `event.projectNotice` since, oldest first (bounded). */
  notices: CoreProjectNotice[];
  /**
   * S-516 (N-c NC8, D-400): the set-aside edits the package's `trash/` keeps until the user empties it (read at the
   * open, after a Save As and after a set-aside notice), or null/absent when there are none. S-527: the user empties
   * it with "Empty set-aside edits" (`project.emptyTrash`).
   */
  setAside?: { files: number; bytes: number; canEmpty: boolean } | null;
  /**
   * S-533 (+ S-530): what plays differently from the document now (a plugin bypassed or silent, sampler zones silent
   * live), from the core's playback notices; cleared when resolved (core-playback-notices.ts). Absent reads as none.
   */
  playbackIssues?: CorePlaybackIssue[];
  /**
   * S-761 (red team F1): the last burst of each one-off playback event kind (`busFxEditDropped`,
   * `arrangementBusFxLoading`), merged and told once. Kept apart from `notices`, so a burst never evicts a refusal.
   */
  playbackEvents?: CorePlaybackEvent[];
  openedAt: number;
}

// Process-local correlation only. The session object rotates on each open, even for identical project IDs.
const playbackOwners = new WeakMap<object, number>();
let lastPlaybackOwner = 0;
export function playbackOwnerId(session: object): number {
  const currentOwner = playbackOwners.get(session);
  if (currentOwner !== undefined) return currentOwner;
  const id = ++lastPlaybackOwner;
  playbackOwners.set(session, id);
  return id;
}

let current: CoreProjectState | null = null;
// Process-local lifetime of the displayed binding. A path, UUID and even the clock
// can be identical when the same package is closed and opened again.
let bindingGeneration = 0;
export function currentBindingRevision(): string { return `binding-${bindingGeneration}`; }
let closing = false;
let opening = false;
/** S-496 (D32 as built): the core said `identityUnavailable {why}` (it runs without a registry): no push while set. */
let identityUnavailable: string | null = null;

/** The `identityUnavailable` notice's why, or null. Engine-wide, not per project: `sas-core` decides it at its start (its registry argument), so it holds for the app's run. */
export function coreIdentityUnavailable(): string | null {
  return identityUnavailable;
}

/** Written by core-project-session.ts and {@link noteIdentityUnavailable} only (cleared by the session's test reset). */
export function setCoreIdentityUnavailable(why: string | null): void {
  identityUnavailable = why;
}

/**
 * `event.projectNotice {kind: "identityUnavailable", why}` from the app's always-on engine event forwarder (ipc.ts):
 * `sas-core` publishes it once, after its FIRST request (the launch handshake), before any project is open and before
 * the core project session subscribes. True when it was recorded now. The C++ engine never sends it.
 */
export function noteIdentityUnavailable(params: Record<string, unknown> | undefined): boolean {
  if (!params || params.kind !== 'identityUnavailable' || identityUnavailable !== null) return false;
  identityUnavailable = typeof params.why === 'string' && params.why !== '' ? params.why : 'no project registry';
  return true;
}

/**
 * S-563: engine notices (core-playback-notices.ts `isEngineNotice`) the core project session did not hear itself:
 *   - the always-on engine event forwarder's copies (ipc.ts), held ONLY while the session is not listening (red team
 *     (2): it listens on the same shared stream, so a copy held while it listens would be told twice);
 *   - `system.version`'s `startupNotices` at the launch handshake (audio-engine-manager.ts): as the core builds it, only
 *     `fdLimitLow` among the engine kinds (`identityUnavailable` is not held here: ipc.ts records it on its own path).
 * NOT covered: what the core sends only to its first requester, the handshake's fresh socket (Play's start-time
 * `deviceRefused`, a store that could not start, held take-recovery notices) when the shared link is not yet connected;
 * that is the core's to fix (S-563 finding 3).
 * The session drains the hold when it attaches and before each engine notice it tells (deduped by key per engine
 * generation). At most {@link MAX_HELD_ENGINE_NOTICES}.
 */
export const MAX_HELD_ENGINE_NOTICES = 32;
let heldEngineNotices: CoreProjectNotice[] = [];
let engineStartGeneration = 0;
let sessionListening = false;

/** Written by core-project-session.ts: true while its listener is attached to the core's event stream. */
export function setCoreSessionListening(next: boolean): void {
  sessionListening = next;
}

/** The forwarder's copy of an engine notice (ipc.ts): held only while the session is not listening (red team (2)). */
export function holdForwardedEngineNotice(params: unknown): void {
  if (!sessionListening) holdEngineNotice(params);
}

/** Hold one engine notice (anything without a string `kind` is ignored). */
export function holdEngineNotice(params: unknown): void {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return;
  const kind = (params as Record<string, unknown>).kind;
  if (typeof kind !== 'string' || heldEngineNotices.length >= MAX_HELD_ENGINE_NOTICES) return;
  heldEngineNotices.push({ ...(params as Record<string, unknown>), kind });
}

/** The held engine notices, oldest first; the hold is emptied. */
export function takeHeldEngineNotices(): CoreProjectNotice[] {
  const out = heldEngineNotices;
  heldEngineNotices = [];
  return out;
}

/**
 * A core engine process is being spawned (before any request, so before any of its notices): what was held for the
 * previous process is dropped and the generation moves (the session tells this process's notices afresh).
 */
export function noteCoreEngineStarting(): void {
  engineStartGeneration += 1;
  heldEngineNotices = [];
}

/** The launch handshake's `system.version` `startupNotices` (a list; anything else holds nothing). */
export function holdCoreStartupNotices(startupNotices: unknown): void {
  if (!Array.isArray(startupNotices)) return;
  for (const n of startupNotices) {
    // Red team (6): only engine notices (never identityUnavailable, whose own path is ipc.ts's).
    if (n !== null && typeof n === 'object' && !Array.isArray(n) && typeof (n as Record<string, unknown>).kind === 'string' && isEngineNotice({ ...(n as Record<string, unknown>), kind: (n as { kind: string }).kind })) holdEngineNotice(n);
  }
}

/** Moves at every core engine spawn ({@link noteCoreEngineStarting}). */
export function coreEngineStartGeneration(): number {
  return engineStartGeneration;
}

/**
 * True for the whole of a core open/new (red team re-read S-A): from before the outgoing project is released until the
 * new one is adopted or the open has rolled back. Guards that must not hand out the outgoing legacy project
 * (`resolveBoundProject`) treat this window as core.
 */
export function isCoreProjectOpening(): boolean {
  return opening;
}

/** Written by core-project-session.ts only. */
export function setCoreProjectOpening(next: boolean): void {
  const was = opening;
  opening = next;
  if (was !== next) notifyStateChanged();
}

/**
 * S-522: listeners of a change of the open core project or of the opening window (the host capability snapshot).
 * Called after the change, synchronously; a listener's throw is logged, never propagated into the lifecycle.
 */
const stateListeners = new Set<() => void>();

export function onCoreProjectStateChanged(listener: () => void): () => void {
  stateListeners.add(listener);
  return (): void => {
    stateListeners.delete(listener);
  };
}

/** Listeners of "what could not be saved is saved now". */
const writeListeners = new Set<() => void>();

export function onCoreWriteResumed(listener: () => void): () => void {
  writeListeners.add(listener);
  return (): void => {
    writeListeners.delete(listener);
  };
}

export function tellCoreWriteResumed(): void {
  tell(writeListeners, 'that writing goes on');
}

/** Listeners of a change of what plays differently from the document (`playbackIssues`): a track's row says it. */
const issueListeners = new Set<() => void>();

export function onCorePlaybackIssuesChanged(listener: () => void): () => void {
  issueListeners.add(listener);
  return (): void => {
    issueListeners.delete(listener);
  };
}

function tell(listeners: ReadonlySet<() => void>, what: string): void {
  for (const l of [...listeners]) {
    try {
      l();
    } catch (err: unknown) {
      console.warn(`[core-project-state] ${what} listener threw:`, err instanceof Error ? err.message : err);
    }
  }
}

function notifyStateChanged(): void {
  tell(stateListeners, 'a state');
}

/**
 * S-731: listeners of a Save As that moved the open document to another package (its id changed in place, with no
 * state-change notice: `updateCurrentCoreProject`). The core intent sink keeps its session on the copy. A listener's
 * throw is logged, never propagated.
 */
const movedListeners = new Set<(newId: string) => void>();

export function onCoreProjectMoved(listener: (newId: string) => void): () => void {
  movedListeners.add(listener);
  return (): void => {
    movedListeners.delete(listener);
  };
}

/** Written by core-project-session.ts only (Save As, right after the state is updated to the copy). */
export function notifyCoreProjectMoved(newId: string): void {
  bindingGeneration++;
  for (const l of [...movedListeners]) {
    try {
      l(newId);
    } catch (err: unknown) {
      console.warn('[core-project-state] a moved listener threw:', err instanceof Error ? err.message : err);
    }
  }
}

/** A core project is open, or one is being opened (the B1 / S-A guard). */
export function isCoreProjectOpenOrOpening(): boolean {
  return current !== null || opening;
}

/**
 * True from the moment a core `project.close` is sent until it answers (doc 12 §8.1: close / open / new are a
 * barrier in the core; the app sends no panel data write after it starts a close). Every core data writer (S5's
 * `pluginData.put` / `journal.put`) must refuse while this is set rather than send into the barrier.
 */
export function isCoreProjectClosing(): boolean {
  return closing;
}

/** Written by core-project-session.ts only. */
export function setCoreProjectClosing(next: boolean): void {
  closing = next;
}

export function getCurrentCoreProject(): CoreProjectState | null {
  return current;
}

export function isCoreProjectOpen(): boolean {
  return current !== null;
}

/** Written by core-project-session.ts only. */
export function setCurrentCoreProject(next: CoreProjectState | null): void {
  const was = current;
  current = next;
  if (was !== next) {
    bindingGeneration++;
    notifyStateChanged();
  }
}

/** Written by core-project-session.ts only. */
export function updateCurrentCoreProject(patch: Partial<CoreProjectState>): CoreProjectState | null {
  if (!current) return null;
  current = { ...current, ...patch };
  if (patch.playbackIssues) tell(issueListeners, 'a playback issue');
  return current;
}
