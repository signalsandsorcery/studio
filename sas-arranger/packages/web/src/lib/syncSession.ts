/**
 * The web companion's side of the arrangement sync (plan §5.2; the gateway's
 * docs/arranger-sync-api.md): light edits to a DESKTOP arrangement travel as
 * contract ops, compare-and-swapped onto the lineage head.
 *
 * - An edit applies locally at once (the same contract `applyOps` the
 *   gateway runs) and joins `pending`; ~1.5 s after the last gesture ends
 *   (S-199: never mid-drag — `hold` / `release`) the whole queue is POSTed as
 *   ONE batch against the head we know (`base`).
 * - 200: the server's `applied` list is replayed onto `base` — the new base,
 *   verified against `doc_hash` (canonical JSON + SHA-256; a mismatch
 *   re-reads the head doc rather than trusting either side).
 * - 409 stale_head (the desktop moved first): rebase — apply `ops_since` to
 *   `base`, replay `pending` on top (ops the desktop's changes made
 *   impossible drop, with a note), retry. Never a dead end (S-199): when the
 *   push `diverged` / is `too_far`, this device's document is first kept as
 *   a proposal on the lineage (`snapshot`), then the head is adopted and
 *   `pending` replayed onto it; what no longer applies is listed.
 * - Another device's changes (a fast-forward or a rebase) reach listeners
 *   with their ops, exact inverse and who made them; a head re-read whole
 *   is diffed (`replaceDocOps`) so even then the fields are known.
 * - 409 update_required: stop; the page says "update required".
 * - 422: the server refused the batch — it is dropped and the view reverts.
 * - 5xx / network: keep the queue, back off, retry (and on `online`).
 *
 * Pure apart from the injected transport and scheduler, so every path is
 * tested without a network.
 */
import {
  applyOps,
  canonicalJson,
  CONTRACT_VERSION,
  replaceDocOps,
  type ArrangementDoc,
  type DraftDocResponse,
  type Op,
  type OpsResponse,
  type SceneCatalog,
  type StaleHeadDetail,
} from '@signalsandsorcery/arranger-contract';

import type { Attribution } from './attribution';

export type SyncStatus = 'synced' | 'pending' | 'saving' | 'offline' | 'retrying' | 'update_required';

/** A gateway refusal with its structured `detail` (status 0 = the network failed). */
export class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    readonly detail: unknown,
    message: string
  ) {
    super(message);
  }
}

export interface SyncTransport {
  postOps(draftId: string, ops: Op[], contractVersion: string): Promise<OpsResponse>;
  getDoc(draftId: string): Promise<DraftDocResponse>;
  /** SHA-256 hex of a string's UTF-8 bytes. */
  sha256(text: string): Promise<string>;
  /** The ops from `ancestorId` (exclusive) to `draftId` (S-197): a fast-forward that knows what changed (and, per batch, who). */
  opsSince?(draftId: string, ancestorId: string): Promise<{ ops: Op[]; batches?: Array<{ draft_id: string } & Attribution> }>;
}

/** Another device's change as it reached this one (S-199). */
export interface RemoteChange {
  /** What changed: the ops replayed, or a re-read head's difference. */
  ops: Op[];
  /** Their exact inverse on the document before them (the toast's Undo sends it as new ops). */
  inverse: Op[];
  /** Who, when the server said; else null. */
  from: Attribution | null;
  /** The head it brought us to. */
  headDraftId: string;
}

/** `schedule(fn, ms)` runs fn later and returns a canceller (setTimeout in the app, manual in tests). */
export type Scheduler = (fn: () => void, ms: number) => () => void;

export interface SyncSnapshot {
  /** The server head we know, and its document. */
  baseDraftId: string;
  baseDoc: ArrangementDoc;
  /** base + pending: what the editor shows. */
  doc: ArrangementDoc;
  /** Local ops the server hasn't acknowledged yet (normalized). */
  pending: Op[];
  status: SyncStatus;
  /** Things the user should know (refused or overridden edits), newest last. */
  notes: string[];
  error: string | null;
}

/** A push goes this long after the last edit (a gesture's ops arrive when it ends). */
export const GESTURE_QUIET_MS = 1_500;
const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000];
const MAX_REBASES = 3;

function detailOf(error: unknown): Record<string, unknown> {
  const detail = error instanceof SyncHttpError ? error.detail : null;
  return detail && typeof detail === 'object' ? (detail as Record<string, unknown>) : {};
}

export class SyncSession {
  private state: SyncSnapshot;
  private readonly listeners = new Set<(snapshot: SyncSnapshot) => void>();
  private readonly remoteListeners = new Set<(ops: Op[] | null, change: RemoteChange | null) => void>();
  private cancelTimer: (() => void) | null = null;
  private inflight: Promise<void> | null = null;
  private failures = 0;
  /** A gesture is under way (S-199): pushes wait for its end. */
  private held = false;
  private deferred = false;
  /** The base our document was last kept as a proposal on (once per dead end, however often the retry runs). */
  private snapshotted: string | null = null;

  constructor(
    head: { draftId: string; doc: ArrangementDoc },
    private readonly deps: {
      transport: SyncTransport;
      schedule: Scheduler;
      catalog?: SceneCatalog;
      /** Keep this device's document as a proposal on the lineage (POST …/snapshot) before adopting the head. */
      snapshot?: (doc: ArrangementDoc) => Promise<unknown>;
      /** An op in words, for the list of what no longer applies. */
      describe?: (op: Op, doc: ArrangementDoc | null) => string;
    }
  ) {
    this.state = {
      baseDraftId: head.draftId,
      baseDoc: head.doc,
      doc: head.doc,
      pending: [],
      status: 'synced',
      notes: [],
      error: null,
    };
  }

  snapshot(): SyncSnapshot {
    return this.state;
  }

  subscribe(listener: (snapshot: SyncSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Another device's edits arrived (S-197): their ops (null only when what
   * changed can't be told), and the change in full (S-199: inverse, who).
   * Per-device undo, the toast and the flash listen.
   */
  subscribeRemote(listener: (ops: Op[] | null, change: RemoteChange | null) => void): () => void {
    this.remoteListeners.add(listener);
    return () => this.remoteListeners.delete(listener);
  }

  private remote(ops: Op[] | null, change: RemoteChange | null = null): void {
    if (ops !== null && ops.length === 0) return;
    for (const listener of this.remoteListeners) listener(ops, change);
  }

  /**
   * What changed from `before` to a head document read whole: the
   * replaceDocOps difference (the fields are known even then). Null when that
   * can't be replayed cleanly here (say, a track this page's catalog lacks).
   */
  private difference(before: ArrangementDoc, after: ArrangementDoc, headDraftId: string): RemoteChange | null {
    const result = this.replay(before, replaceDocOps(before, after, { trackStates: true, sceneGains: true, layout: true, altPicks: true }));
    if (result.dropped.length > 0 || !result.doc) return null;
    return { ops: result.applied, inverse: result.inverse, from: null, headDraftId };
  }

  private set(patch: Partial<SyncSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener(this.state);
  }

  private note(text: string): void {
    this.set({ notes: [...this.state.notes, text].slice(-20) });
  }

  private replay(doc: ArrangementDoc, ops: Op[]) {
    return applyOps(doc, ops, this.deps.catalog ? { catalog: this.deps.catalog } : {});
  }

  /** Apply an edit locally and queue it. Returns what didn't apply (with reasons). */
  edit(ops: Op[]): Array<{ op: Op; reason: string }> {
    return this.apply(ops).dropped;
  }

  /** `edit`, also returning the batch's exact inverse (S-197: per-device undo records it). */
  apply(ops: Op[]): { inverse: Op[]; dropped: Array<{ op: Op; reason: string }> } {
    if (this.state.status === 'update_required') return { inverse: [], dropped: ops.map((op) => ({ op, reason: 'update_required' })) };
    const result = this.replay(this.state.doc, ops);
    if (result.applied.length > 0 && result.doc) {
      this.set({ doc: result.doc, pending: [...this.state.pending, ...result.applied], status: this.inflight ? 'saving' : 'pending' });
      this.plan(GESTURE_QUIET_MS);
    }
    return { inverse: result.applied.length > 0 ? result.inverse : [], dropped: result.dropped.map((d) => ({ op: d.op, reason: d.reason })) };
  }

  /** A gesture began (a finger or the mouse is down on the editor): pushes wait. */
  hold(): void {
    this.held = true;
  }

  /** The gesture ended: push ~1.5 s from now if anything waits. */
  release(): void {
    if (!this.held) return;
    this.held = false;
    if (this.deferred || this.state.pending.length > 0) {
      this.deferred = false;
      this.plan(GESTURE_QUIET_MS);
    }
  }

  private plan(ms: number): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (this.held) {
      this.deferred = true;
      return;
    }
    this.cancelTimer = this.deps.schedule(() => {
      this.cancelTimer = null;
      void this.flush();
    }, ms);
  }

  /** Push everything pending now (also what the debounce calls). */
  flush(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.state.pending.length === 0 || this.state.status === 'update_required') return Promise.resolve();
    this.inflight = this.push().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async push(): Promise<void> {
    for (let attempt = 0; attempt <= MAX_REBASES; attempt++) {
      const batch = this.state.pending.slice();
      if (batch.length === 0) return;
      this.set({ status: 'saving', error: null });
      try {
        const response = await this.deps.transport.postOps(this.state.baseDraftId, batch, CONTRACT_VERSION);
        await this.acknowledge(batch.length, response);
        this.failures = 0;
        return;
      } catch (error) {
        const detail = detailOf(error);
        const status = error instanceof SyncHttpError ? error.status : 0;
        if (status === 409 && detail.error === 'stale_head') {
          let rebased: boolean;
          try {
            rebased = await this.rebase(detail as unknown as StaleHeadDetail);
          } catch (rebaseError) {
            // Couldn't read the head or keep the snapshot (offline, a 5xx): keep everything, try again later.
            const s = rebaseError instanceof SyncHttpError ? rebaseError.status : 0;
            this.set({ status: s === 0 ? 'offline' : 'retrying', error: (rebaseError as Error).message });
            this.plan(BACKOFF_MS[Math.min(this.failures++, BACKOFF_MS.length - 1)]);
            return;
          }
          if (rebased) continue; // retry on the new head
          // No head named: keep every edit; the project poll (remoteHead) or the retry catches up.
          this.set({ status: 'retrying', error: 'The arrangement moved on the server — catching up.' });
          this.plan(BACKOFF_MS[Math.min(this.failures++, BACKOFF_MS.length - 1)]);
          return;
        }
        if (status === 409 && detail.error === 'update_required') {
          this.set({ status: 'update_required', error: 'This page runs an older arranger than the server — reload to update.' });
          return;
        }
        if (status === 422 || (status >= 400 && status < 500 && status !== 408 && status !== 429)) {
          // Refused as a batch: drop it and show what the server has.
          this.set({ pending: this.state.pending.slice(batch.length) });
          this.rebuild();
          this.note(`The server refused ${batch.length} edit(s): ${String(detail.error ?? (error as Error).message)}. They were undone.`);
          this.set({ status: this.state.pending.length > 0 ? 'pending' : 'synced' });
          if (this.state.pending.length > 0) this.plan(GESTURE_QUIET_MS);
          return;
        }
        // 5xx, 408, 429, or the network: keep everything, try again later.
        const wait = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
        this.failures++;
        this.set({ status: status === 0 ? 'offline' : 'retrying', error: (error as Error).message });
        this.plan(wait);
        return;
      }
    }
    this.set({ status: 'retrying', error: 'The desktop keeps moving the arrangement — retrying shortly.' });
    this.plan(BACKOFF_MS[1]);
  }

  /**
   * The server applied (part of) our batch: its `applied` is the truth. The
   * head's doc_hash is checked on EVERY answer — a no-op too — so a base that
   * drifted from the server's is re-read instead of carried on.
   */
  private async acknowledge(sent: number, response: OpsResponse): Promise<void> {
    let baseDoc = this.state.baseDoc;
    if (response.changed) {
      const next = this.replay(baseDoc, response.applied).doc;
      if (!next) throw new Error('the server applied a batch that deletes the arrangement');
      baseDoc = next;
    }
    if ((await this.deps.transport.sha256(canonicalJson(baseDoc))) !== response.doc_hash) {
      baseDoc = (await this.deps.transport.getDoc(response.head_draft_id)).doc;
    }
    if (response.dropped.length > 0) {
      const reasons = [...new Set(response.dropped.map((d) => d.reason))].join(', ');
      this.note(`${response.dropped.length} edit(s) didn't apply on the server (${reasons}).`);
    }
    this.set({ baseDraftId: response.head_draft_id, baseDoc, pending: this.state.pending.slice(sent) });
    this.rebuild();
    this.set({ status: this.state.pending.length > 0 ? 'pending' : 'synced' });
    if (this.state.pending.length > 0) this.plan(GESTURE_QUIET_MS);
  }

  /**
   * The desktop moved first: catch up with the head, then replay our pending
   * ops on top. `ops_since` is null when the push diverged or is too far
   * behind: never a dead end (S-199) — keep this device's document as a
   * proposal, then re-read the head doc and replay onto it. False when the
   * refusal named no head to catch up with. Throws when the head (or the
   * snapshot) can't be reached: nothing is adopted, the push retries.
   */
  private async rebase(stale: StaleHeadDetail): Promise<boolean> {
    const head = stale.head_draft_id;
    if (!head) return false;
    let baseDoc: ArrangementDoc | null = null;
    if (!stale.diverged && !stale.too_far && Array.isArray(stale.ops_since)) {
      const result = this.replay(this.state.baseDoc, stale.ops_since);
      baseDoc = result.doc;
      if (baseDoc) this.remote(stale.ops_since, { ops: stale.ops_since, inverse: result.inverse, from: null, headDraftId: head });
    }
    if (!baseDoc) {
      await this.keepAsProposal();
      baseDoc = (await this.deps.transport.getDoc(head)).doc;
      const change = this.difference(this.state.baseDoc, baseDoc, head);
      this.remote(change ? change.ops : null, change);
    }
    this.set({ baseDraftId: head, baseDoc });
    this.rebuild('Some of your edits no longer apply after the desktop’s changes and were dropped');
    return true;
  }

  /**
   * This device's document, kept as a proposal before a dead end's head is
   * adopted (once per base). A refusal (too many, invalid, missing stems) is
   * said and the adoption goes on; offline / 5xx throws (nothing adopted).
   */
  private async keepAsProposal(): Promise<void> {
    if (!this.deps.snapshot || this.state.pending.length === 0 || this.snapshotted === this.state.baseDraftId) return;
    try {
      await this.deps.snapshot(this.state.doc);
      this.snapshotted = this.state.baseDraftId;
      this.note('This arrangement changed elsewhere in a way your edits can’t merge into, so your version is saved as a proposal — nothing is lost. Your edits are replayed on the latest version.');
    } catch (error) {
      const status = error instanceof SyncHttpError ? error.status : 0;
      if (status === 0 || status === 408 || status >= 500) throw error;
      this.snapshotted = this.state.baseDraftId;
      this.note(`Your version couldn’t be saved as a proposal (${String(detailOf(error).error ?? (error as Error).message)}); your edits are replayed on the latest version.`);
    }
  }

  /** doc = base + pending, re-deriving pending from what still applies (listed when `describe` can say what). */
  private rebuild(dropNote?: string): void {
    const result = this.replay(this.state.baseDoc, this.state.pending);
    if (dropNote && result.dropped.length > 0) {
      const what = this.deps.describe ? `: ${[...new Set(result.dropped.map((d) => this.deps.describe!(d.op, this.state.baseDoc)))].join('; ')}` : '';
      this.note(`${dropNote} (${result.dropped.length})${what}.`);
    }
    this.set({ doc: result.doc ?? this.state.baseDoc, pending: result.applied });
  }

  /**
   * The project poll saw a new head. With nothing pending: fast-forward to it.
   * With edits pending: push them — the CAS answers stale_head and we rebase.
   */
  async remoteHead(headDraftId: string): Promise<void> {
    if (headDraftId === this.state.baseDraftId || this.inflight) return;
    if (this.state.pending.length > 0) {
      await this.flush();
      return;
    }
    // Replay what changed when the server can say (so undo knows the fields, the toast who); else re-read the head whole.
    const before = this.state.baseDoc;
    let next: ArrangementDoc | null = null;
    let ops: Op[] | null = null;
    let change: RemoteChange | null = null;
    if (this.deps.transport.opsSince) {
      try {
        const got = await this.deps.transport.opsSince(headDraftId, this.state.baseDraftId);
        const result = this.replay(before, got.ops);
        next = result.doc;
        ops = got.ops;
        change = { ops: got.ops, inverse: result.inverse, from: lastAttribution(got.batches), headDraftId };
      } catch {
        ops = null; // too far, or not an ancestor: the head doc below
      }
    }
    if (!next) {
      next = (await this.deps.transport.getDoc(headDraftId)).doc;
      change = this.difference(before, next, headDraftId);
      ops = change ? change.ops : null;
    }
    if (this.state.pending.length > 0 || this.inflight) return; // an edit raced the fetch: the push will rebase
    this.set({ baseDraftId: headDraftId, baseDoc: next, doc: next, status: 'synced' });
    this.remote(ops, change);
  }

  /** Browser back online: push what waited. */
  online(): void {
    if (this.state.pending.length > 0) void this.flush();
  }

  /**
   * Make this device's arrangement `target` (S-199 "Restore this version"):
   * ONE batch of new ops (replaceDocOps, mute / solo, scene gains, the row
   * order and the take picks included) on top of what is here now. Returns its inverse (the undo
   * entry) and what didn't apply.
   */
  restore(target: ArrangementDoc): { ops: Op[]; inverse: Op[]; dropped: Array<{ op: Op; reason: string }> } {
    const ops = replaceDocOps(this.state.doc, target, { trackStates: true, sceneGains: true, layout: true, altPicks: true });
    if (ops.length === 0) return { ops, inverse: [], dropped: [] };
    const result = this.apply(ops);
    return { ops, ...result };
  }

  dispose(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.listeners.clear();
    this.remoteListeners.clear();
  }
}

/** Who made the newest batch that says (the gateway attributes each draft, S-199). */
function lastAttribution(batches: Array<{ draft_id: string } & Attribution> | undefined): Attribution | null {
  for (const batch of [...(batches ?? [])].reverse()) {
    if (batch.client_kind || batch.device_label) return { client_kind: batch.client_kind ?? null, device_label: batch.device_label ?? null };
  }
  return null;
}
