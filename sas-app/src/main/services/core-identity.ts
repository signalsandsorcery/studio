/**
 * S-496 (S-493 identity rows; doc 12 §8.3; ADR 0006 D32 and its as-built notes): a core project's identity as the
 * app shows it, and whether it may be pushed to the cloud. Pure: no I/O (the session and the push gate act on it).
 *
 * Wire (`project.new` / `open` / `saveAs` / `snapshot` and `project.resolveIdentity` replies, `writer.rs`
 * `identity_json`): `identity: {state, copiedFrom, why?, retryable?, otherPath?, errno?}`.
 *   - `state`: `ok | duplicate | busy | unverified | conflict`.
 *   - `why`: `readOnly`, `commitFailed` (with `errno` `ENOSPC | EROFS | EACCES | io`), `volumeAmbiguous`,
 *     `originalUnreachable`, `registryBusy`, `registryRecovered`, `registryWriteFailed`, `unverifiedPeer`, and as built
 *     `volumeUnknown` (the folder's own volume cannot be told; `resolveIdentity {keep: true}` is refused
 *     `IDENTITY_VOLUME_UNKNOWN`) and `noRegistry` (a core with no document registry: never `ok`).
 *   - `otherPath` is for the UI only: never logged, never in telemetry (N9). This module puts it in a dialog's text
 *     and nowhere else.
 * Notices (`event.projectNotice`): `reidentified {projectId, copiedFrom, why}`, `reidentifyFailed {why, errno}`,
 * `identityUnverified {why}`, `identityConflict`, and `identityUnavailable {why}` (startup: no registry; no push
 * confirm while it lasts).
 *
 * The cloud rule (D32): the arranger cloud `documentId` is `project.id`, and there is no push unless the state is
 * `ok`. `unverified` asks once at the first push ("Is this the original?"); `conflict` asks the D-354 question.
 */

import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';

export type CoreIdentityState = 'ok' | 'duplicate' | 'busy' | 'unverified' | 'conflict';

export const IDENTITY_STATES: readonly CoreIdentityState[] = ['ok', 'duplicate', 'busy', 'unverified', 'conflict'];

export interface CoreIdentity {
  /** A state this app does not know (a newer core) reads as `unverified` with `unknownState` set: no push. */
  state: CoreIdentityState;
  why: string | null;
  copiedFrom: string | null;
  retryable: boolean;
  /** UI only (N9). */
  otherPath: string | null;
  errno: string | null;
  unknownState?: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The identity block, or null when the reply has none (a core built before D32). Malformed fields degrade (a newer
 * core's state is `unverified` + `unknownState`, so it can never be pushed); a non-object is null.
 */
export function parseCoreIdentity(v: unknown): CoreIdentity | null {
  if (!isRecord(v)) return null;
  const raw = typeof v.state === 'string' ? v.state : '';
  const known = (IDENTITY_STATES as readonly string[]).includes(raw);
  return {
    state: known ? (raw as CoreIdentityState) : 'unverified',
    why: typeof v.why === 'string' ? v.why : null,
    copiedFrom: typeof v.copiedFrom === 'string' ? v.copiedFrom : null,
    retryable: v.retryable === true,
    otherPath: typeof v.otherPath === 'string' ? v.otherPath : null,
    errno: typeof v.errno === 'string' ? v.errno : null,
    ...(known ? {} : { unknownState: raw || '(none)' }),
  };
}

/** What the project header shows for an identity (null: nothing to show). */
export interface IdentityRow {
  tone: 'error' | 'warning' | 'info';
  title: string;
  message: string;
  /** The one action the row offers. */
  action: 'saveAs' | 'reopen' | 'freeSpace' | 'resolve' | 'confirmAtPush' | 'openWritable' | null;
  /** True when this identity can never reach the cloud until it changes (no confirm offered). */
  pushBlocked: boolean;
}

/** The busy state's automatic reopen (D32 rev. 3 R2-N9): at most 5 tries over about 30 s. */
export const IDENTITY_BUSY_REOPEN_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000];

/**
 * The display row for each state and why (D32 *What the app shows*; the as-built `volumeUnknown`, `noRegistry`;
 * S-493). `readOnly` is the document's mode (an `unverified` read-only open offers no push and no confirm).
 * `afterRetries` marks a `busy` identity whose automatic reopens are spent.
 */
export function identityRow(identity: CoreIdentity | null, opts: { readOnly: boolean; songName: string; identityUnavailable?: string | null; afterRetries?: boolean }): IdentityRow | null {
  if (opts.identityUnavailable) {
    return {
      tone: 'warning',
      title: 'Cloud sync is off',
      message: `${APP_DISPLAY_NAME} cannot check whether this project is a copy right now (${opts.identityUnavailable}), so nothing is pushed to the cloud until it can.`,
      action: null,
      pushBlocked: true,
    };
  }
  if (!identity) {
    return {
      tone: 'warning',
      title: 'Cloud sync is off',
      message: 'The running engine does not report whether this project is a copy, so it is not pushed to the cloud.',
      action: null,
      pushBlocked: true,
    };
  }
  switch (identity.state) {
    case 'ok':
      return null;
    case 'duplicate':
      return duplicateRow(identity);
    case 'busy':
      return opts.afterRetries
        ? { tone: 'warning', title: 'Opened read-only', message: 'The project registry is busy, so this project opened read-only. Reopen it to edit.', action: 'reopen', pushBlocked: true }
        : { tone: 'info', title: 'Reopening...', message: 'The project registry is busy; the project is reopened automatically.', action: null, pushBlocked: true };
    case 'conflict':
      return {
        tone: 'warning',
        title: 'Two copies claim this project',
        message: `Two copies of "${opts.songName}" claim the same cloud arrangements. Choose which one keeps them before this one is pushed.`,
        action: 'resolve',
        pushBlocked: false,
      };
    case 'unverified':
      return unverifiedRow(identity, opts.readOnly);
    default:
      return null;
  }
}

function duplicateRow(i: CoreIdentity): IdentityRow {
  const base = { tone: 'warning' as const, title: 'Opened read-only', pushBlocked: true };
  switch (i.why) {
    case 'readOnly':
      return { ...base, message: 'This is a copy on a read-only location: Save As to edit.', action: 'saveAs' };
    case 'commitFailed':
      if (i.errno === 'ENOSPC') return { ...base, message: 'This copy could not be given its own identity because the disk is full. Free some space, then reopen.', action: 'freeSpace' };
      if (i.errno === 'EROFS' || i.errno === 'EACCES') return { ...base, message: 'This copy could not be given its own identity: the disk or folder is read-only.', action: 'saveAs' };
      return { ...base, message: 'This copy could not be given its own identity (a write failed). Reopen it to try again.', action: 'reopen' };
    case 'volumeAmbiguous':
    case 'originalUnreachable':
      return { ...base, message: 'Copy of another project: Save As to edit.', action: 'saveAs' };
    default:
      return { ...base, message: 'This is a copy of another project and opened read-only: Save As to edit.', action: 'saveAs' };
  }
}

function unverifiedRow(i: CoreIdentity, readOnly: boolean): IdentityRow {
  if (i.why === 'volumeUnknown') {
    return { tone: 'warning', title: 'Cloud sync is off', message: 'This disk cannot be identified, so this project is not pushed to the cloud.', action: null, pushBlocked: true };
  }
  if (i.why === 'noRegistry') {
    return { tone: 'warning', title: 'Cloud sync is off', message: 'The engine runs without its project registry, so copies cannot be told apart and nothing is pushed to the cloud.', action: null, pushBlocked: true };
  }
  if (i.unknownState !== undefined) {
    return { tone: 'warning', title: 'Cloud sync is off', message: `This project's identity (${i.unknownState}) is not known to this version, so it is not pushed to the cloud.`, action: null, pushBlocked: true };
  }
  if (readOnly || i.why === 'readOnly') {
    return { tone: 'info', title: 'Not synced', message: 'Open from a writable location to sync.', action: 'openWritable', pushBlocked: true };
  }
  return {
    tone: 'info',
    title: 'Not yet confirmed',
    message: `${APP_DISPLAY_NAME} could not confirm this is the original project. You are asked once, at the first cloud push.`,
    action: 'confirmAtPush',
    pushBlocked: false,
  };
}

/** What a cloud push of this identity needs first. */
export type PushDecision =
  | { kind: 'push' }
  | { kind: 'confirmOriginal' }
  | { kind: 'chooseCopy'; otherPath: string | null }
  | { kind: 'refuse'; reason: string };

export function pushDecision(identity: CoreIdentity | null, opts: { readOnly: boolean; songName: string; identityUnavailable?: string | null }): PushDecision {
  const row = identityRow(identity, opts);
  if (identity?.state === 'ok' && !opts.identityUnavailable) return { kind: 'push' };
  if (!row || row.pushBlocked || !identity) return { kind: 'refuse', reason: row?.message ?? 'This project cannot be pushed to the cloud right now.' };
  if (identity.state === 'conflict') return { kind: 'chooseCopy', otherPath: identity.otherPath };
  if (identity.state === 'unverified') return { kind: 'confirmOriginal' };
  return { kind: 'refuse', reason: row.message };
}

/** The first-push confirm (mgmt's NS4 ruling). */
export function confirmOriginalQuestion(songName: string): { title: string; message: string; buttons: [string, string, string] } {
  return {
    title: 'Push to the cloud',
    message: `Is this the original "${songName}"?`,
    buttons: ['Yes, this is the original', 'No, it is a copy', 'Cancel'],
  };
}

/** The D-354 question ("Ask me (Recommended)"). `otherPath` is shown here and nowhere else (N9). */
export function chooseCopyQuestion(songName: string, thisPath: string, otherPath: string | null): { title: string; message: string; detail: string; buttons: [string, string, string] } {
  return {
    title: 'Two copies of this project',
    message: `Two copies of "${songName}" claim the same cloud arrangements. Which one keeps them?`,
    detail: `This folder: ${thisPath}\nThe other folder: ${otherPath ?? '(unknown)'}`,
    buttons: ['This folder', 'The other folder', 'Decide later'],
  };
}

/** The banner of an identity notice (null: nothing to show). */
export function identityNoticeBanner(n: { kind: string; [k: string]: unknown }): { severity: 'error' | 'warning' | 'info'; title: string; message: string; sticky: boolean } | null {
  switch (n.kind) {
    case 'reidentified':
      return {
        severity: 'info',
        title: 'Copy identified',
        message: 'This project is a copy, so it got its own identity: it no longer shares cloud arrangements with the project it was copied from.',
        sticky: false,
      };
    case 'reidentifyFailed':
      return { severity: 'warning', title: 'Opened read-only', message: 'This copy could not be given its own identity, so it opened read-only.', sticky: true };
    case 'identityUnverified':
      return null; // the identity row says it (no toast at every open)
    case 'identityConflict':
      return null; // the D-354 dialog says it
    case 'identityUnavailable':
      return {
        severity: 'warning',
        title: 'Cloud sync is off',
        message: `${APP_DISPLAY_NAME} cannot check whether projects are copies right now, so nothing is pushed to the cloud until it can.`,
        sticky: false,
      };
    default:
      return null;
  }
}

/** The notice kinds this module owns (the session routes them here). */
export const IDENTITY_NOTICE_KINDS: ReadonlySet<string> = new Set(['reidentified', 'reidentifyFailed', 'identityUnverified', 'identityConflict', 'identityUnavailable']);

/** The core's refusals of `project.resolveIdentity`, in words. */
export function resolveIdentityRefusal(errorCode: string): string {
  switch (errorCode) {
    case 'IDENTITY_SETTLED':
      return "The project's identity was already settled.";
    case 'IDENTITY_VOLUME_UNKNOWN':
      return 'This disk cannot be identified, so this folder cannot keep the cloud arrangements.';
    case 'READ_ONLY':
      return 'The project is read-only, so its identity cannot change. Open it from a writable location.';
    case 'ENGINE_BUSY':
      return 'The engine is busy (an import or an arrangement request is in flight). Try again in a moment.';
    case 'METHOD_NOT_FOUND':
      return 'The running engine cannot settle a project identity.';
    default:
      return `The project identity could not be settled (${errorCode}).`;
  }
}
