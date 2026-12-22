/**
 * S-485 (L5 slice S3, doc 12 §2.3): `CoreDocumentStore`, the app's read model of the open core project.
 *
 * It holds the latest `project.snapshot` (parsed, `core-document.ts`) and a lazy clip cache filled by `project.clips`.
 *
 * How it refreshes (doc 12 §2.3; core `s479-c8a`):
 *   - `event.intentApplied {seq, actor, command, scope}` (control.rs `intent`, published after the swap) → re-read the
 *     whole snapshot, ONE read in flight. The core gives each client one FIFO for replies and events
 *     (`crates/wire/src/outbox.rs`), so an answer holds every intent announced before it, and its `seq` says which.
 *     An intent announced after the read was answered makes the answer "behind": it is read again. A behind answer
 *     whose seq advanced is progress and is never capped; only answers that advance nothing are (red team B1), and a
 *     backstop timer re-reads whenever the store comes to rest behind the highest seq announced.
 *   - Seq order: an event at or below the highest seq seen is a duplicate and is dropped. An event more than one past
 *     it is a GAP (a lost event: a reconnect, a dropped line); a gap, or a snapshot AHEAD of every event seen, drops
 *     the whole clip cache and is announced as a resync (`scope: ['*']`).
 *   - A snapshot older than the one held is never adopted. One of another project (its `project.id`) means the
 *     document under the store changed (a façade `project.load`, a second client): it is adopted as a resync, with a
 *     warning (red team S4). `event.projectLoaded` forces the same re-read.
 *   - A failed read is retried with a bounded backoff (S1a). A link that comes back (reconnect, restart) is resynced
 *     by the runtime (`resync()`, S1b).
 *   - The open window (S1c): `beginOpen()` buffers events until `reset()` holds the open's snapshot, then replays
 *     them by seq, so an event that shares a chunk with the snapshot reply is not lost.
 *   - Session changes emit no `intentApplied`: `sceneActivated`, `deckStateChanged`, `transportStateChanged
 *     {property: loopRange}` (core session.rs) re-read too.
 *   - `sideFileChanged {path, sha, committed: true}` (side.rs `sides_committed`) is outside the snapshot: recorded and
 *     announced, never re-read; only a committed one is durable (§8.1).
 *   - `projectCommitted {generation, lastSeq}` moves `committed` forward in place (never backwards).
 *
 * Read-your-writes (S2): `whenAtLeast(seq)` resolves once the document holds `seq`.
 *
 * S-504 (D31 B2, doc 12 §8.4, obligation 8): every seq the core gives comes with its `openEpoch` (the snapshot, the
 * `intentApplied` / `projectCommitted` events, the intent replies via {@link CoreDocumentStore.noteReply}). The store
 * keeps the open it last learned and the highest seq learned IN that open (`basePoint()`, what a batch id's
 * `firstBaseSeq` / `firstBaseEpoch` are read from). A seq of another open is never mixed in: an epoch change is a new
 * open under the store (a core restart, a reopen), so its seq space starts afresh, exactly like `projectLoaded`. A
 * core before track B sends no epoch: nothing here changes then, and `basePoint()` is null.
 *
 * What it emits: one `CoreDocumentChange` per adopted read (the runtime relays it as `core:document-changed`).
 * Every dependency is injected so the tests drive it from transcripts.
 */

import type { CoreCallResult } from './core-project-client';
import { parseCoreClips, parseCoreSnapshot, type CoreClip, type CoreDocument } from './core-document';

export type CoreDocumentChangeReason = 'intent' | 'session' | 'resync' | 'side' | 'availability';

export interface CoreDocumentChange {
  /** `core:<path>` of the open project. */
  projectId: string;
  /** The document's seq after the change. */
  seq: number;
  /** The seq before it. */
  fromSeq: number;
  /** Union of the intents' scope keys (`track:<id>:levelDb`, `clip:<id>:notes`, …); `['*']` on a resync. */
  scope: string[];
  /** The last actor (`user`, `agent:<runId>`, `cli`, `mcp`, `plugin:<id>`, …), or null for a session/resync change. */
  actor: string | null;
  /** Every distinct actor folded into this change, the latest last. */
  actors: string[];
  reason: CoreDocumentChangeReason;
  /**
   * S-602 (S-599 D33 A2): an undo or a redo (an `intentApplied` with `undoes` / `redoes`) is folded into this change, so
   * every derived value (Animate's ducks and fades) must be re-derived at once. Absent: no stack move.
   */
  stackMove?: true;
}

export interface CoreDocumentStoreDeps {
  /** Defer head notifications until the store has checked the read still belongs to this document. */
  fetchSnapshot(): Promise<CoreCallResult<unknown> & { notifyHead?: () => void }>;
  /** `project.clips {clipIds}` (the raw result). */
  fetchClips(clipIds: string[]): Promise<CoreCallResult<unknown>>;
  emit(change: CoreDocumentChange): void;
  now(): number;
  warn(message: string): void;
  /** A one-shot timer (default: setTimeout); returns its cancel. */
  setTimer?(fn: () => void, ms: number): () => void;
}

/** S-504: the open epoch's grammar (D31 B2: 16 hex digits). */
const OPEN_EPOCH = /^[0-9a-f]{16}$/i;

/** Consecutive reads that advance nothing before the loop rests (the backstop timer then takes over). */
export const MAX_NO_PROGRESS_READS = 3;
/** The backstop re-read when the store rests behind an announced seq: 150 ms, doubling, at most 5 s. */
export const BEHIND_BACKSTOP_MS = 150;
export const BEHIND_BACKSTOP_MAX_MS = 5_000;
/**
 * Backstop rounds before the store accepts the core's answer as the truth (round 3 S-C): it then sets the announced
 * seq to the document's, warns, and resyncs on the next real event.
 */
export const MAX_BACKSTOP_ROUNDS = 5;
/**
 * A failed read is retried after 250 ms, 500 ms, … (doubling) up to this many times; after that it keeps retrying
 * every `FAILED_READ_MAX_MS` while the document is behind or a change is pending (round 3 N-1).
 */
export const MAX_FAILED_READ_RETRIES = 6;
export const FAILED_READ_BASE_MS = 250;
export const FAILED_READ_MAX_MS = 8_000;
/** The noted causes kept while reads fail (past it they fold into one resync). */
export const MAX_PENDING = 1000;
/** Events buffered during an open (past it the open is announced as a resync). */
export const MAX_BUFFERED_EVENTS = 1000;
/** The clip cache: least recently used dropped first, bounded by clips and by notes. */
export const MAX_CACHED_CLIPS = 512;
export const MAX_CACHED_NOTES = 1_000_000;
/** Clip ids per `project.clips` call, so one call stays well under 0001's 16 MiB reply cap. */
export const CLIP_FETCH_CHUNK = 32;
/** Eviction generations kept before the whole cache is dropped instead. */
export const MAX_CLIP_GENERATIONS = 4096;
/** `whenAtLeast`'s default bound. */
export const WHEN_AT_LEAST_TIMEOUT_MS = 5_000;

const SESSION_EVENTS = new Set(['sceneActivated', 'deckStateChanged']);
/** The store's own marker for a buffer that overflowed during an open (never a core event name). */
const BUFFER_OVERFLOW = '#bufferOverflow';

/** One noted cause of a refresh. An intent's `seq` decides which snapshot announces it; the rest have none. */
interface PendingEntry {
  seq: number | null;
  reason: CoreDocumentChangeReason;
  scope: readonly string[];
  actor: string | null;
  /** S-602: the intent was an undo or a redo. */
  stackMove?: true;
}

interface Waiter {
  seq: number;
  resolve: (doc: CoreDocument) => void;
  reject: (err: Error) => void;
  cancelTimer: () => void;
}

type ReadOutcome = { kind: 'failed' } | { kind: 'discarded' } | { kind: 'read'; advanced: boolean; behind: boolean };

function rank(r: CoreDocumentChangeReason): number {
  return r === 'resync' ? 3 : r === 'intent' ? 2 : 1;
}

function newerCommit(
  a: { generation: number; lastSeq: number },
  b: { generation: number; lastSeq: number }
): { generation: number; lastSeq: number } {
  if (b.generation !== a.generation) return b.generation > a.generation ? b : a;
  return b.lastSeq >= a.lastSeq ? b : a;
}

function eventSeq(e: { name: string; params: Record<string, unknown> }): number {
  return e.name === 'intentApplied' && typeof e.params.seq === 'number' ? e.params.seq : Number.POSITIVE_INFINITY;
}

export class CoreDocumentStore {
  private doc: CoreDocument | null = null;
  private projectId: string | null = null;
  private projectUuid: string | null = null;
  /** The uuid `savingAs` set aside, with the store epoch it belongs to (restored by `saveAsRefused`). */
  private savingAsPrior: { epoch: number; uuid: string } | null = null;
  /** Bumped by every open, clear or move: an older read cannot update the new owner. */
  private epoch = 0;
  // A client can reuse this store across opens, including older cores without wire epochs.
  // Keep the token stable through ordinary snapshots and commits.
  private playbackSession: object = {};

  getPlaybackSession(): object | null {
    return this.doc && !this.swapNext ? this.playbackSession : null;
  }
  /** The highest intent seq seen (events and adopted snapshots). */
  private seenSeq = 0;
  private pending: PendingEntry[] = [];
  private inFlight: Promise<void> | null = null;
  private again = false;
  private buffered: Array<{ name: string; params: Record<string, unknown> }> | null = null;
  private timerCancel: (() => void) | null = null;
  private failedReads = 0;
  private backstopRounds = 0;
  /** The next adoption swaps the document whatever its seq (a `projectLoaded`). */
  private swapNext = false;
  /** The backstop gave up: the next real event resyncs. */
  private resyncOnNextEvent = false;
  private waiters: Waiter[] = [];
  private readonly clips = new Map<string, CoreClip>();
  private cachedNotes = 0;
  /** Per clip: bumped on eviction, so a fetch that raced it is not cached. */
  private readonly clipGen = new Map<string, number>();
  /** Bumped when the whole cache is dropped. */
  private clipEpoch = 0;
  private readonly sideFiles = new Map<string, string | null>();
  private lastError: string | null = null;
  private readonly warned = new Set<string>();
  /** S-504: the open the store last learned (null: none yet, or a core that sends no epoch). */
  private openEpoch: string | null = null;
  /** S-504: the highest seq learned within `openEpoch` (snapshot, events, replies). */
  private learnedSeq = -1;
  /**
   * S-504 r2 (S5): every epoch this store has held. An epoch in here that is not the current one is an EARLIER open:
   * its events, replies and snapshots are stale and ignored (they never flip the held open back). Kept across closes.
   */
  private readonly pastEpochs = new Set<string>();

  constructor(private readonly deps: CoreDocumentStoreDeps) {}

  /** The document, or null when no core project is held. */
  getDocument(): CoreDocument | null {
    return this.doc;
  }

  getProjectId(): string | null {
    return this.projectId;
  }

  /** The last refresh failure, or null after a good one. */
  getLastError(): string | null {
    return this.lastError;
  }

  /** The side files announced since the open (path → sha). */
  getSideFiles(): ReadonlyMap<string, string | null> {
    return this.sideFiles;
  }

  /** The highest intent seq announced (the document catches up to it). */
  getSeenSeq(): number {
    return this.seenSeq;
  }

  /**
   * S-504 (D31): the seq and epoch a batch id's first send names: the highest seq learned in the current open, with
   * that open's epoch; null when no epoch is known (a core before track B, or between a new open and its re-read).
   */
  basePoint(): { seq: number; openEpoch: string } | null {
    if (!this.doc || this.openEpoch === null || this.learnedSeq < 0) return null;
    return { seq: this.learnedSeq, openEpoch: this.openEpoch };
  }

  /** S-504: the open the store last learned, or null. */
  getOpenEpoch(): string | null {
    return this.openEpoch;
  }

  /**
   * S-504: a seq the app learned from a reply (an intent reply, a replay's `currentHeadSeq`), with its epoch. A reply
   * of another open than the one held means a new open under the store: it is re-read as a resync.
   */
  noteReply(seq: number, openEpoch: string | undefined): void {
    if (!this.doc || openEpoch === undefined || !Number.isInteger(seq) || seq < 0) return;
    this.learn(seq, openEpoch, 'an intent reply');
  }

  /** S-669 identity-only lease. Private readers cannot adopt, schedule or publish through it. */
  captureCheckpointIdentity(logicalProjectId: string, openEpoch: string): { assertCurrent(): void } {
    const token = this.epoch;
    const projectId = this.projectId;
    const assertCurrent = (): void => {
      if (!projectId || token !== this.epoch || this.projectId !== projectId || !this.doc ||
          this.projectUuid !== logicalProjectId || this.doc.project.id !== logicalProjectId ||
          this.openEpoch !== openEpoch || this.doc.openEpoch !== openEpoch || this.swapNext) {
        throw new Error('Original checkpoint document identity is no longer current.');
      }
    };
    assertCurrent();
    return Object.freeze({ assertCurrent });
  }

  /** The clips and notes the cache holds. */
  getClipCacheSize(): { clips: number; notes: number } {
    return { clips: this.clips.size, notes: this.cachedNotes };
  }

  /** The open begins: drop everything and buffer events until `reset()` holds the open's snapshot. */
  beginOpen(): void {
    this.clear();
    this.buffered = [];
  }

  /**
   * Hold the open's snapshot (the raw `project.snapshot` result), then replay the events buffered since `beginOpen`
   * (intents in seq order). Returns the failure when the snapshot cannot be read; the store is then empty.
   */
  reset(raw: unknown, projectId: string): { ok: true; document: CoreDocument } | { ok: false; error: string } {
    const buffered = this.buffered ?? [];
    this.clear();
    const parsed = parseCoreSnapshot(raw, this.deps.now());
    if (!parsed.ok) {
      const error = `project.snapshot: the core's reply has an unexpected shape at ${parsed.path} (${parsed.why})`;
      this.lastError = error;
      return { ok: false, error };
    }
    this.doc = parsed.value;
    this.projectId = projectId;
    this.projectUuid = parsed.value.project.id;
    this.seenSeq = parsed.value.seq;
    if (this.openEpoch !== null) this.pastEpochs.add(this.openEpoch);
    this.openEpoch = parsed.value.openEpoch;
    if (this.openEpoch !== null) this.pastEpochs.delete(this.openEpoch);
    this.learnedSeq = parsed.value.openEpoch !== null ? parsed.value.seq : -1;
    this.warnDocument(parsed.value);
    const replay = buffered.map((e, i) => ({ e, i })).sort((a, b) => eventSeq(a.e) - eventSeq(b.e) || a.i - b.i);
    for (const { e } of replay) this.handleEvent(e.name, e.params);
    return { ok: true, document: parsed.value };
  }

  /**
   * Save As moved the package: the project's id string changed and the copy has its own uuid. `raw` is the snapshot
   * the session read after the move (one read, red team N4); without it the store re-reads.
   */
  movedTo(projectId: string, raw?: unknown): void {
    if (!this.doc) return;
    // Detach source reads, but preserve the edit queue and any requested follow-up refresh.
    const refresh = this.again;
    this.epoch++;
    this.cancelTimer();
    this.inFlight = null;
    this.again = false;
    this.failedReads = this.backstopRounds = 0;
    this.playbackSession = {};
    this.projectId = projectId;
    this.projectUuid = null;
    this.savingAsPrior = null;
    this.dropClips();
    this.note('resync', [], null);
    if (raw === undefined) {
      void this.schedule('force');
      return;
    }
    const parsed = parseCoreSnapshot(raw, this.deps.now());
    if (!parsed.ok) {
      this.fail(`project.snapshot after Save As: unexpected shape at ${parsed.path} (${parsed.why})`);
      void this.schedule('force');
      return;
    }
    const behind = this.adopt(parsed.value);
    if (refresh) void this.schedule('force');
    else if (behind) this.armBackstop();
  }

  /**
   * Save As is about to run: the copy has its own uuid, so a read answered after the copy (one FIFO) is not a
   * foreign document (round 3 N-5).
   */
  savingAs(): void {
    if (!this.doc) return;
    this.savingAsPrior = this.projectUuid !== null ? { epoch: this.epoch, uuid: this.projectUuid } : null;
    this.projectUuid = null;
  }

  /**
   * Save As was refused or failed: no copy exists, so the document is still the one `savingAs` set aside. Its uuid
   * comes back and the foreign-document check is armed again. Nothing changes when the store moved on meanwhile (a
   * close or open bumped the epoch, or a read adopted a document and so set the uuid itself).
   */
  saveAsRefused(): void {
    const prior = this.savingAsPrior;
    this.savingAsPrior = null;
    if (!prior || !this.doc || prior.epoch !== this.epoch || this.projectUuid !== null) return;
    if (this.doc.project.id !== prior.uuid) return;
    this.projectUuid = prior.uuid;
  }

  /** Forget the document (close). Any read in flight is discarded when it lands; waiters are rejected. */
  clear(): void {
    this.epoch++;
    this.playbackSession = {};
    this.buffered = null;
    this.cancelTimer();
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) {
      w.cancelTimer();
      w.reject(new Error('The core project was closed.'));
    }
    this.doc = null;
    this.projectId = null;
    this.projectUuid = null;
    this.seenSeq = 0;
    this.pending = [];
    this.again = false;
    this.failedReads = 0;
    this.backstopRounds = 0;
    this.swapNext = false;
    this.resyncOnNextEvent = false;
    // A read in flight belongs to the old epoch: it is discarded when it lands, and a new read may start at once.
    this.inFlight = null;
    this.dropClips();
    this.sideFiles.clear();
    this.lastError = null;
    if (this.openEpoch !== null) this.pastEpochs.add(this.openEpoch);
    this.openEpoch = null;
    this.learnedSeq = -1;
  }

  /** Re-read the snapshot whatever the events said (a link came back; the document under the store changed). */
  resync(): Promise<void> {
    if (!this.doc) return Promise.resolve();
    this.dropClips();
    this.note('resync', [], null);
    return this.schedule('force');
  }

  /**
   * Resolves with the document once it holds `seq` (read-your-writes for a tool that wrote an intent and then reads).
   * Rejects when the project closes or the bound passes.
   */
  whenAtLeast(seq: number, timeoutMs: number = WHEN_AT_LEAST_TIMEOUT_MS): Promise<CoreDocument> {
    const doc = this.doc;
    if (!doc) return Promise.reject(new Error('No core project is open.'));
    if (doc.seq >= seq) return Promise.resolve(doc);
    return new Promise<CoreDocument>((resolve, reject) => {
      const waiter: Waiter = { seq, resolve, reject, cancelTimer: () => undefined };
      waiter.cancelTimer = this.timer(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error(`the project document did not reach seq ${seq} within ${timeoutMs} ms (it holds ${this.doc?.seq ?? 'none'})`));
      }, timeoutMs);
      this.waiters.push(waiter);
      // The intent's own event normally schedules the read; if it was already seen, make sure one is coming.
      if (seq <= this.seenSeq && !this.inFlight) void this.schedule('force');
    });
  }

  /** One core event (the name without `event.`). Unknown events are ignored. */
  handleEvent(name: string, params: Record<string, unknown>): void {
    if (this.buffered !== null && !this.doc) {
      if (this.buffered.length < MAX_BUFFERED_EVENTS) this.buffered.push({ name, params });
      else if (this.buffered.length === MAX_BUFFERED_EVENTS) this.buffered.push({ name: BUFFER_OVERFLOW, params: {} });
      return;
    }
    if (!this.doc) return;
    if (name === BUFFER_OVERFLOW) {
      this.deps.warn(`[CoreDocument] more than ${MAX_BUFFERED_EVENTS} events arrived during the open: re-reading the document`);
      void this.resync();
      return;
    }
    if (this.resyncOnNextEvent) {
      this.resyncOnNextEvent = false;
      this.dropClips();
      this.note('resync', [], null);
    }
    // S-504: an event of another open is a new open under the store (its seq space starts afresh).
    if ((name === 'intentApplied' || name === 'projectCommitted') && this.eventOfAnotherOpen(name, params)) return;
    if (name === 'intentApplied') this.onIntentApplied(params);
    else if (SESSION_EVENTS.has(name)) this.onSessionChanged();
    else if (name === 'transportStateChanged') {
      if (params.property === 'loopRange') this.onSessionChanged();
    } else if (name === 'sideFileChanged') this.onSideFileChanged(params);
    else if (name === 'projectCommitted') this.onCommitted(params);
    else if (name === 'projectLoaded') {
      this.deps.warn('[CoreDocument] the core announced projectLoaded: re-reading the document');
      // A new document under the store: its seq space starts afresh (round 3 S-B).
      this.swapNext = true;
      void this.resync();
    }
  }

  /** Resolves when no read is running (tests; the open path does not wait). */
  async whenIdle(): Promise<void> {
    while (this.inFlight) await this.inFlight;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Clips
  // ---------------------------------------------------------------------------------------------------------------

  /** A cached clip (a hit refreshes its recency), or undefined (no fetch). */
  peekClip(clipId: string): CoreClip | undefined {
    const c = this.clips.get(clipId);
    if (c) this.touchClip(c);
    return c;
  }

  /**
   * The clips, from the cache or `project.clips` calls of at most `CLIP_FETCH_CHUNK` ids for the missing ones. A
   * clip evicted while its fetch was in flight is returned but not cached (the fetched notes may predate the edit).
   */
  async getClips(clipIds: readonly string[]): Promise<CoreCallResult<CoreClip[]>> {
    if (!this.doc) return { ok: false, errorCode: 'NO_PROJECT', error: 'No core project is open.' };
    const missing = [...new Set(clipIds.filter((c) => !this.clips.has(c)))];
    const fetched = new Map<string, CoreClip>();
    for (let i = 0; i < missing.length; i += CLIP_FETCH_CHUNK) {
      const chunk = missing.slice(i, i + CLIP_FETCH_CHUNK);
      const epoch = this.epoch;
      const clipEpoch = this.clipEpoch;
      const gens = new Map(chunk.map((c) => [c, this.clipGen.get(c) ?? 0] as const));
      const r = await this.deps.fetchClips(chunk);
      if (!r.ok) return r;
      const parsed = parseCoreClips(r.data);
      if (!parsed.ok) {
        return { ok: false, errorCode: 'REPLY_SHAPE', error: `project.clips: unexpected shape at ${parsed.path} (${parsed.why})` };
      }
      for (const c of parsed.value) {
        fetched.set(c.id, c);
        if (epoch === this.epoch && clipEpoch === this.clipEpoch && (this.clipGen.get(c.id) ?? 0) === gens.get(c.id)) {
          this.cacheClip(c);
        }
      }
    }
    const out: CoreClip[] = [];
    for (const id of clipIds) {
      const cached = this.clips.get(id);
      const clip = fetched.get(id) ?? cached;
      if (!clip) return { ok: false, errorCode: 'NOT_FOUND', error: `clip ${id} is not in the document` };
      if (!fetched.has(id) && cached) this.touchClip(cached);
      out.push(clip);
    }
    return { ok: true, data: out };
  }

  private touchClip(c: CoreClip): void {
    this.clips.delete(c.id);
    this.clips.set(c.id, c);
  }

  private cacheClip(c: CoreClip): void {
    const old = this.clips.get(c.id);
    if (old) {
      this.clips.delete(c.id);
      this.cachedNotes -= old.notes.length;
    }
    if (c.notes.length > MAX_CACHED_NOTES) return; // larger than the whole budget: served, never cached
    this.clips.set(c.id, c);
    this.cachedNotes += c.notes.length;
    while (this.clips.size > MAX_CACHED_CLIPS || this.cachedNotes > MAX_CACHED_NOTES) {
      const oldest = this.clips.keys().next().value;
      if (oldest === undefined) break;
      this.cachedNotes -= this.clips.get(oldest)?.notes.length ?? 0;
      this.clips.delete(oldest);
    }
  }

  private evictClip(clipId: string): void {
    const old = this.clips.get(clipId);
    if (old) {
      this.clips.delete(clipId);
      this.cachedNotes -= old.notes.length;
    }
    this.clipGen.set(clipId, (this.clipGen.get(clipId) ?? 0) + 1);
    if (this.clipGen.size > MAX_CLIP_GENERATIONS) this.dropClips();
  }

  private dropClips(): void {
    this.clips.clear();
    this.cachedNotes = 0;
    // The epoch bump invalidates every fetch in flight, so the per-clip generations can go too.
    this.clipGen.clear();
    this.clipEpoch++;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------------------------------------------

  private onIntentApplied(params: Record<string, unknown>): void {
    const seq = params.seq;
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) {
      this.deps.warn('[CoreDocument] intentApplied without a seq: re-reading the snapshot');
      this.dropClips();
      this.note('resync', [], null);
      void this.schedule('force');
      return;
    }
    if (seq <= this.seenSeq) return; // a duplicate, or already in the snapshot held
    const gap = seq > this.seenSeq + 1;
    this.seenSeq = seq;
    const scope = Array.isArray(params.scope) ? params.scope.filter((s): s is string => typeof s === 'string') : [];
    const actor = typeof params.actor === 'string' ? params.actor : null;
    // S-602 (S-599 D33 A2): the core's undo / redo lines carry `undoes` / `redoes` (never key on the command name).
    const stackMove = params.undoes !== undefined || params.redoes !== undefined;
    if (gap) {
      this.deps.warn(`[CoreDocument] intent seq gap (got ${seq}): dropping the clip cache and re-reading the snapshot`);
      this.dropClips();
      this.note('resync', scope, actor, seq, stackMove);
    } else {
      // The core's clip key is `clip:<id>:notes` (model apply.rs); any `clip:<id>…` key evicts that clip.
      for (const k of scope) if (k.startsWith('clip:')) this.evictClip(k.slice('clip:'.length).split(':')[0] ?? '');
      this.note('intent', scope, actor, seq, stackMove);
    }
    void this.schedule('intent');
  }

  /**
   * S-504: learn an event's epoch and seq. True when the event belongs to another open than the one held: the store
   * then re-reads the document as a new one (its seq space starts afresh) and the event is not processed further.
   */
  private eventOfAnotherOpen(name: string, params: Record<string, unknown>): boolean {
    const epoch = params.openEpoch;
    if (typeof epoch !== 'string' || !OPEN_EPOCH.test(epoch)) return false;
    const seq = name === 'projectCommitted' ? params.lastSeq : params.seq;
    return this.learn(typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 ? seq : null, epoch, `event.${name}`);
  }

  /**
   * S-504: one learned (seq, epoch). True when the source must not be processed further: an epoch of an EARLIER open
   * (r2 S5: stale, ignored, the held open unchanged) or a NEW open (its seq space starts afresh: the document is
   * re-read as a new one; the seq learned with it is already a base of the new open).
   */
  private learn(seq: number | null, epoch: string, from: string): boolean {
    if (this.openEpoch === epoch || (this.openEpoch === null && !this.pastEpochs.has(epoch))) {
      this.openEpoch = epoch;
      if (seq !== null && seq > this.learnedSeq) this.learnedSeq = seq;
      return false;
    }
    if (this.pastEpochs.has(epoch)) {
      this.warnOnce(`[CoreDocument] ${from} of an earlier open of the core (epoch ${epoch}) ignored`);
      return true;
    }
    this.deps.warn(`[CoreDocument] ${from} belongs to a newer open of the core (epoch ${epoch}, held ${this.openEpoch ?? 'none'}): re-reading the document`);
    if (this.openEpoch !== null) this.pastEpochs.add(this.openEpoch);
    this.openEpoch = epoch;
    this.learnedSeq = seq ?? -1;
    this.swapNext = true;
    void this.resync();
    return true;
  }

  private warnOnce(m: string): void {
    if (this.warned.has(m)) return;
    this.warned.add(m);
    this.deps.warn(m);
  }

  private onSessionChanged(): void {
    this.note('session', ['session'], null);
    void this.schedule('force');
  }

  private onSideFileChanged(params: Record<string, unknown>): void {
    if (typeof params.path !== 'string' || !this.doc || !this.projectId) return;
    if (params.committed !== true) {
      // Only a committed side file is durable (§8.1); anything else is not the current value.
      this.deps.warn(`[CoreDocument] sideFileChanged for ${params.path} without committed: true: ignored`);
      return;
    }
    const sha = typeof params.sha === 'string' ? params.sha : null;
    this.sideFiles.set(params.path, sha);
    this.deps.emit({
      projectId: this.projectId,
      seq: this.doc.seq,
      fromSeq: this.doc.seq,
      scope: [`side:${params.path}`],
      actor: null,
      actors: [],
      reason: 'side',
    });
  }

  private onCommitted(params: Record<string, unknown>): void {
    if (!this.doc) return;
    const generation = params.generation;
    const lastSeq = params.lastSeq;
    if (typeof generation !== 'number' || typeof lastSeq !== 'number') return;
    this.doc = { ...this.doc, committed: newerCommit(this.doc.committed, { generation, lastSeq }) };
  }

  private note(reason: CoreDocumentChangeReason, scope: readonly string[], actor: string | null, seq: number | null = null, stackMove = false): void {
    this.pending.push({ seq, reason, scope, actor, ...(stackMove ? { stackMove: true as const } : {}) });
    // Reads failing for a long time: fold the backlog into one resync rather than grow without bound.
    if (this.pending.length > MAX_PENDING) this.pending = [{ seq: null, reason: 'resync', scope: [], actor: null }];
  }

  /**
   * The change a snapshot at `seq` announces: every noted cause it holds (intents up to `seq`, and every cause with
   * no seq), folded; the intents past it stay noted for the next read.
   */
  private takeChange(seq: number): { reason: CoreDocumentChangeReason; scope: string[]; actors: string[]; stackMove?: true } {
    const taken = this.pending.filter((e) => e.seq === null || e.seq <= seq);
    this.pending = this.pending.filter((e) => e.seq !== null && e.seq > seq);
    let reason: CoreDocumentChangeReason = 'session';
    const scope = new Set<string>();
    const actors: string[] = [];
    let stackMove = false;
    for (const e of taken) {
      if (e.stackMove) stackMove = true;
      if (rank(e.reason) > rank(reason)) reason = e.reason;
      for (const k of e.scope) scope.add(k);
      if (e.actor) {
        const at = actors.indexOf(e.actor);
        if (at >= 0) actors.splice(at, 1);
        actors.push(e.actor);
      }
    }
    return { reason, scope: [...scope], actors, ...(stackMove ? { stackMove: true as const } : {}) };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // The coalesced read
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * Start a read, or fold into the one in flight. An intent needs no second read: its seq proves whether the answer
   * holds it (a behind answer is re-read in `loop`). A session change or a forced resync carries no seq, so one that
   * lands while a read is in flight queues one more read.
   */
  private schedule(why: 'intent' | 'force'): Promise<void> {
    if (this.inFlight) {
      if (why === 'force') this.again = true;
      return this.inFlight;
    }
    this.cancelTimer();
    const run = this.loop().finally(() => {
      if (this.inFlight === run) this.inFlight = null;
    });
    this.inFlight = run;
    return run;
  }

  private async loop(): Promise<void> {
    const epoch = this.epoch;
    let noProgress = 0;
    do {
      this.again = false;
      const r = await this.refreshOnce();
      if (epoch !== this.epoch) return;
      if (r.kind === 'failed') {
        this.armRetry();
        return;
      }
      if (r.kind === 'read') {
        this.failedReads = 0;
        if (r.advanced || !r.behind) this.backstopRounds = 0;
        if (r.behind) {
          // B1: an answer whose seq advanced is progress (the core is moving): read again, uncapped.
          noProgress = r.advanced ? 0 : noProgress + 1;
          if (noProgress < MAX_NO_PROGRESS_READS) this.again = true;
        }
      }
    } while (epoch === this.epoch && this.again && this.doc);
    if (epoch === this.epoch && this.doc && this.doc.seq < this.seenSeq) this.armBackstop();
  }

  private async refreshOnce(): Promise<ReadOutcome> {
    const epoch = this.epoch;
    let r: Awaited<ReturnType<CoreDocumentStoreDeps['fetchSnapshot']>>;
    try {
      r = await this.deps.fetchSnapshot();
    } catch (err) {
      r = { ok: false, errorCode: 'ENGINE_ERROR', error: err instanceof Error ? err.message : String(err) };
    }
    if (epoch !== this.epoch || !this.doc || !this.projectId) return { kind: 'discarded' }; // closed or reopened
    if (!r.ok) {
      this.fail(`project.snapshot failed: ${r.errorCode}: ${r.error}`);
      return { kind: 'failed' };
    }
    const parsed = parseCoreSnapshot(r.data, this.deps.now());
    if (!parsed.ok) {
      this.fail(`project.snapshot: unexpected shape at ${parsed.path} (${parsed.why})`);
      return { kind: 'failed' };
    }
    r.notifyHead?.();
    if (epoch !== this.epoch || !this.doc || !this.projectId) return { kind: 'discarded' };
    const before = this.doc.seq;
    const behind = this.adopt(parsed.value);
    return { kind: 'read', advanced: (this.doc?.seq ?? before) > before, behind };
  }

  /** Adopt a parsed snapshot (never backwards); returns true when the document is behind an announced seq. */
  private adopt(next: CoreDocument): boolean {
    const prev = this.doc;
    if (!prev || !this.projectId) return false;
    // Round 3 S-B: a foreign document is decided BEFORE the "older" check (a new document's seq space starts
    // afresh, so it may well be below the one held).
    const foreign = this.projectUuid !== null && next.project.id !== this.projectUuid;
    // S-504 r2 (S5): a snapshot of an EARLIER open (a read answered before the reopen) is never adopted.
    if (next.openEpoch !== null && next.openEpoch !== this.openEpoch && this.pastEpochs.has(next.openEpoch)) return true;
    // S-504: a snapshot of a newer open (its epoch) holds another seq space, like a foreign document.
    const reopened = next.openEpoch !== null && prev.openEpoch !== null && next.openEpoch !== prev.openEpoch;
    const swap = foreign || this.swapNext || reopened;
    if (!swap && next.seq < prev.seq) return true; // older than the one held
    if (foreign) {
      // S4: the document under the store changed without the app's own open: swap it, as a resync.
      this.deps.warn(`[CoreDocument] the core now holds project ${next.project.id}, not ${this.projectUuid}: swapping the document`);
    }
    this.projectUuid = next.project.id;
    this.lastError = null;
    if (next.openEpoch !== null) {
      if (this.openEpoch !== next.openEpoch) {
        if (this.openEpoch !== null) this.pastEpochs.add(this.openEpoch);
        this.learnedSeq = -1;
      }
      this.openEpoch = next.openEpoch;
      if (next.seq > this.learnedSeq) this.learnedSeq = next.seq;
    }
    let change: { reason: CoreDocumentChangeReason; scope: string[]; actors: string[]; stackMove?: true };
    if (swap) {
      // The old document's announced seqs and noted causes describe another seq space: drop them.
      this.playbackSession = {};
      this.swapNext = false;
      this.dropClips();
      this.pending = [];
      this.seenSeq = next.seq;
      change = { reason: 'resync', scope: [], actors: [] };
    } else {
      const taken = this.pending.length;
      change = this.takeChange(next.seq);
      // Round 3 S-C: a read that holds nothing new and answers no noted cause emits nothing.
      if (next.seq === prev.seq && taken === this.pending.length) {
        this.doc = { ...next, committed: newerCommit(prev.committed, next.committed) };
        this.settleWaiters();
        return next.seq < this.seenSeq;
      }
    }
    if (next.seq > this.seenSeq) {
      // The snapshot holds intents no event announced: their scopes are unknown.
      this.dropClips();
      change.reason = 'resync';
      this.seenSeq = next.seq;
    }
    this.doc = swap ? next : { ...next, committed: newerCommit(prev.committed, next.committed) };
    this.warnDocument(next);
    this.deps.emit({
      projectId: this.projectId,
      seq: next.seq,
      fromSeq: prev.seq,
      scope: change.reason === 'resync' ? ['*'] : change.scope,
      actor: change.actors.length > 0 ? (change.actors[change.actors.length - 1] ?? null) : null,
      actors: change.actors,
      reason: change.reason,
      ...(change.stackMove ? { stackMove: true as const } : {}),
    });
    this.settleWaiters();
    return next.seq < this.seenSeq;
  }

  private settleWaiters(): void {
    const doc = this.doc;
    if (!doc) return;
    const ready = this.waiters.filter((w) => doc.seq >= w.seq);
    this.waiters = this.waiters.filter((w) => doc.seq < w.seq);
    for (const w of ready) {
      w.cancelTimer();
      w.resolve(doc);
    }
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Timers and logging
  // ---------------------------------------------------------------------------------------------------------------

  private timer(fn: () => void, ms: number): () => void {
    if (this.deps.setTimer) return this.deps.setTimer(fn, ms);
    const t = setTimeout(fn, ms);
    return (): void => clearTimeout(t);
  }

  private cancelTimer(): void {
    this.timerCancel?.();
    this.timerCancel = null;
  }

  /**
   * B1 backstop: the store rests behind an announced seq; read again after 150 ms, doubling up to 5 s. After
   * `MAX_BACKSTOP_ROUNDS` rounds that bring nothing (round 3 S-C) the core's answer is the truth: the announced seq
   * falls back to the document's, a warning is logged, and the next real event resyncs.
   */
  private armBackstop(): void {
    this.cancelTimer();
    const doc = this.doc;
    if (!doc) return;
    if (this.backstopRounds >= MAX_BACKSTOP_ROUNDS) {
      this.deps.warn(
        `[CoreDocument] the core's snapshot stays at seq ${doc.seq} while seq ${this.seenSeq} was announced: accepting it; the next event resyncs`
      );
      this.seenSeq = doc.seq;
      this.pending = this.pending.filter((e) => e.seq === null);
      this.backstopRounds = 0;
      this.resyncOnNextEvent = true;
      return;
    }
    const delay = Math.min(BEHIND_BACKSTOP_MS * 2 ** this.backstopRounds, BEHIND_BACKSTOP_MAX_MS);
    this.backstopRounds++;
    const epoch = this.epoch;
    this.timerCancel = this.timer(() => {
      this.timerCancel = null;
      if (epoch === this.epoch && this.doc && this.doc.seq < this.seenSeq) void this.schedule('force');
    }, delay);
  }

  /** S1a: a failed read is retried with a bounded exponential backoff. */
  private armRetry(): void {
    const doc = this.doc;
    if (!doc) return;
    if (this.failedReads >= MAX_FAILED_READ_RETRIES && doc.seq >= this.seenSeq && this.pending.length === 0) {
      // Nothing is waiting on the read: stop retrying (the next event reads).
      this.fail(`project.snapshot: ${this.failedReads} retries failed; waiting for the next core event`);
      return;
    }
    // N-1: past the fast retries, keep retrying slowly while the document is behind or a change is pending.
    const delay = Math.min(FAILED_READ_BASE_MS * 2 ** Math.min(this.failedReads, 30), FAILED_READ_MAX_MS);
    this.failedReads++;
    this.cancelTimer();
    const epoch = this.epoch;
    this.timerCancel = this.timer(() => {
      this.timerCancel = null;
      if (epoch === this.epoch && this.doc) void this.schedule('force');
    }, delay);
  }

  private warnDocument(doc: CoreDocument): void {
    for (const w of doc.warnings) {
      if (this.warned.has(w)) continue;
      this.warned.add(w);
      this.deps.warn(`[CoreDocument] ${w}`);
    }
  }

  private fail(message: string): void {
    if (message !== this.lastError) this.deps.warn(`[CoreDocument] ${message}`);
    this.lastError = message;
  }
}
