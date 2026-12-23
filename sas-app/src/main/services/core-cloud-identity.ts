/**
 * S-496 (S-488 app half; doc 12 §8.2, §8.3; ADR 0006 D32; D-350, D-351, D-354; mgmt's NS4 ruling): a core project's
 * identity in the arranger cloud.
 *
 *   - **The cloud documentId is `project.id` from the snapshot** (D-350). Core mode never uses the legacy
 *     `document_id || project.id` fallback (the removed push-service.ts) nor any path-derived key.
 *   - **Cloud sync state is keyed by documentId** (the core-mode home of `arrangement_sync*`: the remote project,
 *     the last synced draft). It is DROPPED whenever the core reports a fresh id (a `reidentified` copy, a Save As, a
 *     `resolveIdentity {keep: false}`), so a copy never pushes into the original's cloud lineage. Nothing is ever
 *     carried from `copiedFrom`.
 *   - **No push unless the identity is `ok`.** `unverified` asks once at the first push; `conflict` asks the D-354
 *     question; every other state refuses with its row's words (core-identity.ts).
 *   - **A re-identified copy's first push creates a new cloud project**, which counts against the plan's project
 *     limit: the gateway's 429 `arranger_project_limit_exceeded` is shown with its own words, never as "busy".
 *
 * The store is machine-local (the music DB holds no core project state, doc 12 §2.1): one small JSON file in the
 * app's userData. With no core project open nothing here runs.
 */

import * as fs from 'fs';
import { retryOnBusySync } from '../../shared/retry-fs';
import * as path from 'path';
import { coreAppDataClient } from './core-app-data';
import type { ArrangerLimitDetail } from './arranger/arranger-limit';
import {
  chooseCopyQuestion,
  confirmOriginalQuestion,
  pushDecision,
  resolveIdentityRefusal,
  type CoreIdentity,
} from './core-identity';

/** D-350: the cloud documentId of a core project. Never a fallback. */
export function coreCloudDocumentId(cur: { uuid: string }): string {
  return cur.uuid;
}

export interface CoreCloudSyncState {
  remoteProjectId: string | null;
  syncedDraftId: string | null;
  /** Free-form per-arrangement links (S7 fills them). */
  arrangements?: Record<string, { remoteArrangementId: string | null; syncedDraftId: string | null }>;
  updatedAt: string;
}

/** The core-mode cloud sync state, keyed by documentId (doc 12 §8.2). */
export class CoreCloudSyncStore {
  private cache: Record<string, CoreCloudSyncState> | null = null;

  constructor(private readonly file: string) {}

  private load(): Record<string, CoreCloudSyncState> {
    if (this.cache) return this.cache;
    let text: string | null = null;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      // NN4: only "no file yet" reads as empty; any other read error refuses (the file is never overwritten).
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.cache = {};
        return this.cache;
      }
      throw new Error(`the cloud sync state cannot be read (${(err as NodeJS.ErrnoException).code ?? String(err)})`);
    }
    try {
      const raw: unknown = JSON.parse(text);
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('not an object');
      this.cache = raw as Record<string, CoreCloudSyncState>;
    } catch {
      // N7: an unreadable file is set aside, never overwritten by the next set().
      const aside = `${this.file}.unreadable-${Date.now()}`;
      try {
        retryOnBusySync(() => fs.renameSync(this.file, aside));
        console.warn(`[CoreCloud] the cloud sync state file was unreadable; kept as ${aside}`);
      } catch {
        /* best effort */
      }
      this.cache = {};
    }
    return this.cache;
  }

  /** Write `next` durably (temp, fsync, rename, directory fsync); the cache moves only after it succeeded (NN4). */
  private persist(next: Record<string, CoreCloudSyncState>): void {
    const dir = path.dirname(this.file);
    const tmp = `${this.file}.tmp`;
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    retryOnBusySync(() => fs.renameSync(tmp, this.file));
    try {
      const dfd = fs.openSync(dir, 'r');
      try {
        fs.fsyncSync(dfd);
      } finally {
        fs.closeSync(dfd);
      }
    } catch {
      /* a directory fsync is not available everywhere (Windows) */
    }
    this.cache = next;
  }

  get(documentId: string): CoreCloudSyncState | null {
    return this.load()[documentId] ?? null;
  }

  set(documentId: string, patch: Partial<Omit<CoreCloudSyncState, 'updatedAt'>>, now: Date = new Date()): CoreCloudSyncState {
    const all = this.load();
    const prev = all[documentId] ?? { remoteProjectId: null, syncedDraftId: null };
    const next: CoreCloudSyncState = { ...prev, ...patch, updatedAt: now.toISOString() };
    this.persist({ ...all, [documentId]: next });
    return next;
  }

  /** Forget a documentId's state (a fresh id must start with none). True when something was dropped. */
  drop(documentId: string): boolean {
    const all = this.load();
    if (!(documentId in all)) return false;
    const next = { ...all };
    delete next[documentId];
    this.persist(next);
    return true;
  }
}

let store: CoreCloudSyncStore | null = null;

/** The app's store (`<userData>/core-cloud-sync.json`); tests install their own. */
export function coreCloudSyncStore(): CoreCloudSyncStore {
  if (!store) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { app } = require('electron') as typeof import('electron');
    store = new CoreCloudSyncStore(path.join(app.getPath('userData'), 'core-cloud-sync.json'));
  }
  return store;
}

export function _setCoreCloudSyncStoreForTests(next: CoreCloudSyncStore | null): void {
  store = next;
}

/**
 * The core reported a fresh id for the open project (`reidentified`, `savedAs`, `resolveIdentity {keep: false}`):
 * the new id starts with no cloud sync state. The old id's state stays: it belongs to the folder that kept that id.
 */
export function onFreshCoreDocumentId(newDocumentId: string, warn: (m: string) => void = console.warn): void {
  try {
    if (coreCloudSyncStore().drop(newDocumentId)) warn(`[CoreCloud] dropped stale cloud sync state under the fresh id ${newDocumentId}`);
  } catch (err) {
    warn(`[CoreCloud] could not drop the cloud sync state of ${newDocumentId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The push gate
// ---------------------------------------------------------------------------------------------------------------

export interface PushGateProject {
  uuid: string;
  name: string;
  path: string;
  readOnly: boolean;
  identity: CoreIdentity | null;
}

export interface PushGateDeps {
  project(): PushGateProject | null;
  identityUnavailable(): string | null;
  /**
   * Show a question; resolves the chosen button index (the last button is "cancel"; -1: not answered, e.g. the
   * 120 s bound passed). Never called when {@link PushGateDeps.interactive} says no.
   */
  ask(q: { title: string; message: string; detail?: string; buttons: string[] }): Promise<number>;
  /** Rework S8 / NN2: can a window show a question now? Asked only when the caller passed `interactive: true`. */
  interactive(): boolean;
  /** The session takes the settled identity (and the id, when it changed: its cloud sync state is dropped there). */
  adoptResolved(projectId: string, identity: CoreIdentity | null): void;
  actor(): string;
}

export type PushGateResult =
  | { allowed: true; documentId: string; resolved?: 'kept' | 'reidentified' }
  | { allowed: false; reason: string; cancelled?: boolean; needsAnswer?: boolean };

/** Every cloud push of a core project passes here first (S7's push calls it). */
export async function gateCoreCloudPush(deps: PushGateDeps, opts: { interactive?: boolean } = {}): Promise<PushGateResult> {
  const p = deps.project();
  // NN2: a question is shown only when the CALLER says a person is waiting (`interactive: true`, the app's own push
  // button) and a window can show it. CLI, HTTP, MCP and agent pushes pass nothing: they get the question as text.
  const canAsk = opts.interactive === true && deps.interactive();
  if (!p) return { allowed: false, reason: 'No core project is open.' };
  const decision = pushDecision(p.identity, { readOnly: p.readOnly, songName: p.name, identityUnavailable: deps.identityUnavailable() });
  switch (decision.kind) {
    case 'push':
      return { allowed: true, documentId: coreCloudDocumentId(p) };
    case 'refuse':
      return { allowed: false, reason: decision.reason };
    case 'confirmOriginal': {
      const q = confirmOriginalQuestion(p.name);
      // Rework S8: headless never shows a dialog: the refusal carries the question for the person to answer in the app.
      if (!canAsk) return { allowed: false, reason: `${q.message} Answer this in the app before pushing.`, needsAnswer: true };
      const choice = await deps.ask({ ...q, buttons: [...q.buttons] });
      if (choice !== 0 && choice !== 1) return { allowed: false, reason: 'The push was cancelled.', cancelled: true };
      return settle(deps, p, choice === 0);
    }
    case 'chooseCopy': {
      const q = chooseCopyQuestion(p.name, p.path, decision.otherPath);
      if (!canAsk) return { allowed: false, reason: `${q.message} Answer this in the app before pushing.`, needsAnswer: true };
      const choice = await deps.ask({ ...q, buttons: [...q.buttons] });
      if (choice !== 0 && choice !== 1) return { allowed: false, reason: 'Choose which copy keeps the cloud arrangements first.', cancelled: true };
      return settle(deps, p, choice === 0);
    }
    default:
      return { allowed: false, reason: 'This project cannot be pushed to the cloud right now.' };
  }
}

async function settle(deps: PushGateDeps, p: PushGateProject, keep: boolean): Promise<PushGateResult> {
  // Rework S5: `project.resolveIdentity` names no project; the answer is for the project that was asked about. If
  // another one is open now (an agent or the CLI switched while the question was up), nothing is sent.
  const now = deps.project();
  if (!now || now.path !== p.path || now.uuid !== p.uuid) {
    return { allowed: false, reason: 'The project changed while the question was open; nothing was settled. Push again from that project.' };
  }
  const r = await coreAppDataClient().resolveIdentity(keep, { actor: deps.actor() });
  if (!r.ok) return { allowed: false, reason: resolveIdentityRefusal(r.errorCode) };
  // NN3: the project may have changed while the RPC ran: the reply is never adopted into another project.
  const after = deps.project();
  if (!after || after.path !== p.path) {
    return { allowed: false, reason: 'The project changed while its identity was being settled; push again from that project.' };
  }
  deps.adoptResolved(r.data.projectId, r.data.identity);
  // keep: true may answer `conflict` (the original appeared meanwhile, R2-S7): never a silent push.
  if (r.data.identity?.state !== 'ok') {
    const again = pushDecision(r.data.identity, { readOnly: p.readOnly, songName: p.name, identityUnavailable: deps.identityUnavailable() });
    return { allowed: false, reason: again.kind === 'refuse' ? again.reason : 'The identity is not settled yet: push again to choose.' };
  }
  return { allowed: true, documentId: r.data.projectId, resolved: r.data.projectId === p.uuid ? 'kept' : 'reidentified' };
}

// ---------------------------------------------------------------------------------------------------------------
// The gateway's limit refusals (§8.2: a re-identified copy's first push is a new cloud project)
// ---------------------------------------------------------------------------------------------------------------

/** What a core project's push says on a plan-limit 429 (the copy is a new cloud project). */
export function corePushLimitMessage(detail: ArrangerLimitDetail, resolved?: 'kept' | 'reidentified'): string {
  const base =
    detail.error === 'arranger_project_limit_exceeded'
      ? detail.message ?? `Project limit reached for your plan${detail.limit !== null ? ` (${detail.limit})` : ''}. Delete a cloud project to connect a new one.`
      : detail.message ?? 'Your plan has no room left for this push.';
  const copy = resolved === 'reidentified' ? ' This copy has its own identity now, so it counts as a new cloud project.' : '';
  return `${base}${copy}`;
}
