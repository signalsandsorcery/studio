/**
 * S-496 (L5 slice S6, doc 12 §8; ADR 0006 D27 *What the host maps*, *Read-your-writes and order*): panel and app data
 * scoped to the project, a scene or a track, on a project of the engine core: `entity.putData` writes and
 * `entity.getData` reads, with the host's rules.
 *
 *   - Keys are `<pluginId>/<name>`; `<name>` `[A-Za-z0-9_:.-]{1,128}`, the whole at most 256 ASCII bytes. A legacy
 *     name outside the grammar is hashed (`h.<hex>`) and its original kept inside the value (`{originalKey,
 *     value}`); {@link mapLegacyPanelKey} says which.
 *   - A legacy scene key `track:<id>:<name>` whose `<id>` is a track of that scene goes to that track's data; every
 *     other scene key stays on the scene.
 *   - The undo class is per key, from the explicit ledger (core-data-undo-ledger.ts; D27, D-314, re-read NB1). A
 *     key's class never changes in a package (the core refuses `INVALID_PARAMS /undo`); when a package holds the
 *     other class (a ledger edit since it was written), the writer adopts the stored class once and logs the drift
 *     (re-read NS1).
 *   - Undoable writes of one actor join one D26 gesture group while they keep coming (rework S7: a knob drag is one
 *     undo step); an agent run's `plan:` group is kept.
 *   - One ordered path per key, latest wins: a write while the key's previous write is in flight replaces the waiting
 *     value; at most one write per key per {@link PER_KEY_INTERVAL_MS} (the final value always goes).
 *   - The host never sends `ifRef` on SDK writes and never surfaces a refusal to a panel's `.catch`: `ENGINE_BUSY` /
 *     `WRITER_BUSY` are retried (3 tries over about 30 s), then the user is told once. The close barrier
 *     (`PROJECT_CLOSING`) and `READ_ONLY` are reported, never retried.
 *   - Data writes are never batch members and never carry `baseSeq` (core-intents.ts enforces both).
 *   - Reads serve the latest value the app asked for: a value waiting, in flight or retrying here wins over the core's
 *     answer (rework S4), and the core's answer covers its own pending puts. A `missing` key is asked for again and
 *     never read as absent (rework B1).
 *   - A close flushes what waits (busy-retry sleeps cut short) and reports every key it drops (rework S2).
 *   - S-655: a value over 256 KiB sends its large base64 fields as their own blobs first (core-data-blobs.ts), and a
 *     read puts them back, so callers always see the value they wrote (a Surge sound history fits D27's 1 MiB).
 */

import { currentCoreOperationGuard, runInCoreOperationGuard, type CoreOperationGuard } from './core-operation-guard';
import { coreIntentClient, type CoreWriteFailure, type CoreWriteResult } from './core-intents';
import { coreAppDataClient, type DataTarget } from './core-app-data';
import { undoClassFor } from './core-data-undo-ledger';
import { nameCoreStep } from './core-step-labels';
import { currentCoreWrite } from './core-write-store';
import { offloadLargeFields, rehydrateValues } from './core-data-blobs';

/** D27 (S5's per-key debounce): at most one write per key per this interval, the final value always. */
export const PER_KEY_INTERVAL_MS = 500;
/** D27 / C-8b NIT 10: a busy core is retried at most 3 times over about 30 s, then the user hears it. */
export const BUSY_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 20_000];

/** D26: a panel's undoable writes within this window join one gesture group (one undo step: D-314's coalescing). */
export const GESTURE_IDLE_MS = 1_000;
/** B1: a key the core answered `missing` (it did not fit the reply) is asked for again, alone, this many times. */
export const MISSING_REFETCH_TRIES = 2;

export { undoClassFor } from './core-data-undo-ledger';
// S-550 A2 (S11): the key mapping is pure and lives in core-entity-keys.ts (the copy converter's stage A imports it
// without this writer's runtime clients); the names stay importable from here.
import { checkDataKey } from './core-entity-keys';
export { DATA_KEY_MAX_BYTES, DATA_NAME, checkDataKey, hashedName, mapLegacyPanelKey, unwrapHashed, wrapForKey, type MappedKey } from './core-entity-keys';

function targetKey(t: DataTarget): string {
  return t.kind === 'project' ? 'project' : `${t.kind}:${t.id ?? ''}`;
}

export interface EntityDataWriterDeps {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  /** Tell the user that writes could not be saved (one toast per reason per project: N8). */
  notify(message: string): void;
  warn(message: string): void;
}

interface Slot {
  lastEdit?: number;
  /** Where in the project's history the core put the latest answered value. */
  answeredAt?: number;
  failed?: boolean;
  target: DataTarget;
  key: string;
  undo: boolean;
  /** The C-9 actor (and D26 group) of the latest write asked for. */
  actor: string;
  group?: string;
  /** What the musician calls the call that asked for it: the name of its Undo step. */
  stepName?: string;
  /** The latest value the app asked for and has not sent yet. */
  waiting: unknown;
  hasWaiting: boolean;
  waitingGuard?: CoreOperationGuard;
  sendingGuard?: CoreOperationGuard;
  inFlight: boolean;
  /** S4: the value being sent (or sleeping in a busy retry): read-your-writes until the core answers. */
  sending: unknown;
  lastSentAt: number;
  /** A tool is done with it: the next value does not wait for its turn. */
  now?: boolean;
  timer: unknown;
  /** Re-read NS1: the stored-class retry was used (once per key). */
  classRetried?: boolean;
  /** S2: wakes a busy-retry sleep early (a close's flush). */
  wake: (() => void) | null;
  /** Resolves when the key has nothing waiting and nothing in flight. */
  idle: Array<() => void>;
}

export type PutOutcome = { ok: true; ref: string | null } | { ok: false; failure: CoreWriteFailure };

export interface PutOptions {
  /** The key's class from the ledger (core-data-undo-ledger.ts); the default is the ledger's for `key`. */
  undo?: boolean;
  actor?: string;
  /** A caller's own D26 group (`plan:<runId>` keeps an agent run one step); otherwise the writer's gesture group. */
  group?: string;
}

/**
 * The host's writer for core entity data. One instance per app (the open project's id is in each target), reset at
 * every close (`reset`): nothing queued for one project is sent into the next, and what is dropped is reported.
 */
export class CoreEntityDataWriter {
  private slots = new Map<string, Slot>();
  private generation = 0;
  private edit = 0;

  /** A drained but refused value is still unsaved. Capture edits that both start
   * and finish between two reads, without flushing or disturbing other songs. */
  captureSceneCopy(sceneId: string, tracks: readonly string[]): () => boolean {
    const ids = new Set(tracks);
    const generation = this.generation;
    const edit = this.edit;
    const clean = (): boolean => {
      if (generation !== this.generation) return false;
      for (const slot of this.slots.values()) {
        const t = slot.target;
        if (t.kind === 'scene' ? t.id !== sceneId : t.kind !== 'track' || !ids.has(t.id ?? '')) continue;
        if (slot.failed || slot.hasWaiting || slot.inFlight || (slot.lastEdit ?? 0) > edit) return false;
      }
      return true;
    };
    return clean() ? clean : () => false;
  }
  /** S7: the current gesture group per actor and when it last wrote. */
  private gestures = new Map<string, { token: string; lastAt: number }>();
  private gestureSeq = 0;
  /** N8: reasons already told to the user this project. */
  private told = new Set<string>();

  constructor(
    private readonly deps: EntityDataWriterDeps,
    private readonly actor: () => string = (): string => 'app'
  ) {}

  /** Queue a write (`value === null` deletes). Never throws, never rejects: a failure is reported, not returned. */
  put(target: DataTarget, key: string, value: unknown, opts: PutOptions = {}): void {
    const k = checkDataKey(key);
    if (!k.ok) {
      this.tell('invalid', `A panel setting could not be saved (${k.error}).`);
      return;
    }
    const id = `${targetKey(target)}\u0000${key}`;
    let slot = this.slots.get(id);
    const undo = opts.undo ?? undoClassFor(key);
    const actor = opts.actor ?? this.actor();
    if (!slot) {
      slot = { target, key, undo, actor, waiting: undefined, hasWaiting: false, inFlight: false, sending: undefined, lastSentAt: -Infinity, timer: null, wake: null, idle: [] };
      this.slots.set(id, slot);
    } else if (slot.undo !== undo) {
      this.deps.warn(`[CoreData] ${key}: its undo class is fixed (${slot.undo}); the write keeps it`);
    }
    slot.lastEdit = ++this.edit;
    slot.waiting = value;
    slot.waitingGuard = currentCoreOperationGuard();
    slot.hasWaiting = true;
    slot.actor = actor;
    slot.stepName = currentCoreWrite()?.stepName;
    const group = opts.group?.startsWith('plan:') ? opts.group : slot.undo ? this.gestureFor(actor) : undefined;
    if (group !== undefined) slot.group = group;
    else delete slot.group;
    this.schedule(id, slot);
  }

  /** S7: one D26 gesture token per actor while its writes keep coming (idle > GESTURE_IDLE_MS starts a new one). */
  private gestureFor(actor: string): string {
    const now = this.deps.now();
    const g = this.gestures.get(actor);
    if (g && now - g.lastAt <= GESTURE_IDLE_MS) {
      g.lastAt = now;
      return g.token;
    }
    const token = `ui:data:${(this.gestureSeq++).toString(36)}:${now.toString(36)}`.slice(0, 64);
    this.gestures.set(actor, { token, lastAt: now });
    return token;
  }

  /** The value the app last asked for and the core has not answered yet (waiting, in flight or retrying), if any. */
  localValue(target: DataTarget, key: string): { has: boolean; value: unknown } {
    const slot = this.slots.get(`${targetKey(target)}\u0000${key}`);
    if (!slot) return { has: false, value: undefined };
    if (slot.hasWaiting) return { has: true, value: slot.waiting };
    if (slot.inFlight) return { has: true, value: slot.sending };
    return { has: false, value: undefined };
  }

  /** @deprecated the S6 round-1 name of {@link localValue}. */
  waitingValue(target: DataTarget, key: string): { has: boolean; value: unknown } {
    return this.localValue(target, key);
  }

  /**
   * Every key of one target that a document at `seq` may not show yet: its value is not answered, or was answered after
   * that. The document follows the core's answer by a moment, and a panel that reads in it is to find what it wrote.
   */
  localKeys(target: DataTarget, seq: number): string[] {
    const prefix = `${targetKey(target)}\u0000`;
    const out: string[] = [];
    for (const [id, s] of this.slots) if (id.startsWith(prefix) && (s.hasWaiting || s.inFlight || (s.answeredAt ?? 0) > seq)) out.push(s.key);
    return out;
  }

  /** Resolves once every queued write was sent and answered (tests, and a flush before a close). */
  async drain(): Promise<void> {
    await Promise.all(
      [...this.slots.values()].map((s) =>
        s.hasWaiting || s.inFlight ? new Promise<void>((resolve) => s.idle.push(resolve)) : Promise.resolve()
      )
    );
  }

  /**
   * Send now what waits only for its turn, and resolve when it and what is on its way already are answered: a tool's
   * change is in the history before the next edit is. A write that the engine refused as busy keeps its own pace.
   */
  async sendWaiting(): Promise<void> {
    await Promise.all([...this.slots].filter(([, s]) => s.hasWaiting || (s.inFlight && s.wake === null)).map(([id, s]) => new Promise<void>((resolve) => {
      s.idle.push(resolve);
      if (!s.hasWaiting) return;
      s.now = true;
      if (s.timer === null) return; // one is on its way: this one follows at once
      this.deps.clearTimer(s.timer);
      s.timer = null;
      void this.send(id, s);
    })));
  }

  /**
   * Send everything waiting now (the close is about to start: §8.1), cutting busy-retry sleeps short (S2: their one
   * last try lands inside the close's bound), then resolve when every key is idle.
   */
  async flush(): Promise<void> {
    for (const [id, s] of this.slots) {
      if (s.timer !== null) {
        this.deps.clearTimer(s.timer);
        s.timer = null;
        void this.send(id, s);
      }
      s.wake?.();
    }
    await this.drain();
  }

  /**
   * The project closed or switched: drop everything waiting (never sent into the next project). S2: every key that
   * still held an unsaved value is reported, in one notice. Returns the dropped keys.
   */
  reset(): string[] {
    this.generation++;
    const dropped: string[] = [];
    for (const s of this.slots.values()) {
      if (s.timer !== null) this.deps.clearTimer(s.timer);
      if (s.hasWaiting || s.inFlight) dropped.push(s.key);
      s.wake?.();
      for (const r of s.idle) r();
    }
    this.slots.clear();
    this.gestures.clear();
    this.told.clear();
    if (dropped.length > 0) {
      this.deps.warn(`[CoreData] closed with ${dropped.length} panel setting(s) not saved: ${dropped.join(', ')}`);
      this.deps.notify(`${dropped.length === 1 ? 'A panel setting' : `${dropped.length} panel settings`} may not have been saved before the project closed.`);
    }
    return dropped;
  }

  private schedule(id: string, slot: Slot): void {
    if (slot.inFlight || slot.timer !== null) return;
    const wait = slot.now ? 0 : slot.lastSentAt + PER_KEY_INTERVAL_MS - this.deps.now();
    if (wait > 0) {
      slot.timer = this.deps.setTimer(() => {
        slot.timer = null;
        void this.send(id, slot);
      }, wait);
      return;
    }
    void this.send(id, slot);
  }

  private async send(id: string, slot: Slot): Promise<void> {
    if (!slot.hasWaiting || slot.inFlight) return;
    const gen = this.generation;
    slot.sending = slot.waiting;
    slot.sendingGuard = slot.waitingGuard;
    slot.waiting = undefined;
    slot.hasWaiting = false;
    slot.now = false;
    slot.inFlight = true;
    slot.lastSentAt = this.deps.now();
    const outcome = await this.sendWithRetry(slot, gen);
    if (gen !== this.generation) return;
    slot.inFlight = false;
    slot.sending = undefined;
    slot.failed = !outcome.ok;
    if (!outcome.ok) this.report(slot, outcome.failure);
    if (slot.hasWaiting) this.schedule(id, slot);
    else {
      const idle = slot.idle;
      slot.idle = [];
      for (const r of idle) r();
    }
  }

  private async sendWithRetry(slot: Slot, gen: number): Promise<PutOutcome> {
    let { stepName } = slot;
    for (let attempt = 0; ; attempt++) {
      // S-655: large base64 fields first (each its own blob), then the value that names them; per attempt, so a
      // retried or replaced value is offloaded as it is now (a dedup put is cheap and restarts the blob's grace).
      const r: CoreWriteResult<{ ref: string | null; seq: number | null }> = await runInCoreOperationGuard(slot.sendingGuard, async () => {
        const sent = await offloadLargeFields(slot.sending);
        return !sent.ok ? sent : coreIntentClient().putData(
          { target: slot.target.kind === 'project' ? { kind: 'project' } : { kind: slot.target.kind, id: slot.target.id }, key: slot.key, value: sent.data, undo: slot.undo },
          { actor: slot.actor, ...(slot.group !== undefined ? { group: slot.group } : {}) }
        );
      });
      if (r.ok) {
        if (r.data.seq !== null) slot.answeredAt = r.data.seq;
        if (stepName !== undefined && slot.undo && r.data.seq !== null) nameCoreStep(r.data.seq, stepName);
        return { ok: true, ref: r.data.ref };
      }
      // Re-read NS1: the package holds this key with the other class (the ledger changed since it was written). The
      // stored class wins: retry once with it, keep it for the key, and log the drift once (never a toast).
      if (r.errorCode === 'INVALID_PARAMS' && !slot.classRetried && isUndoPointer(r.details)) {
        slot.classRetried = true;
        slot.undo = !slot.undo;
        this.deps.warn(`[CoreData] ${slot.key}: the package stores it as undo:${slot.undo}; the ledger says undo:${!slot.undo}. Kept the stored class.`);
        attempt--;
        continue;
      }
      const delay = BUSY_RETRY_DELAYS_MS[attempt];
      const busy = r.errorCode === 'ENGINE_BUSY' || r.errorCode === 'WRITER_BUSY';
      if (!busy || !r.retryable || delay === undefined || gen !== this.generation) return { ok: false, failure: r };
      await new Promise<void>((resolve) => {
        let done = false;
        const fire = (): void => {
          if (done) return;
          done = true;
          slot.wake = null;
          resolve();
        };
        slot.wake = fire;
        this.deps.setTimer(fire, delay);
      });
      if (gen !== this.generation) return { ok: false, failure: r };
      // A newer value for this key replaces the retried one (latest wins; per-key order is kept: S2 of rework 1).
      if (slot.hasWaiting) {
        slot.sending = slot.waiting;
        ({ stepName } = slot);
        slot.sendingGuard = slot.waitingGuard;
        slot.waiting = undefined;
        slot.hasWaiting = false;
      }
    }
  }

  /** N8: one notice per reason per project. */
  private tell(reason: string, message: string): void {
    if (this.told.has(reason)) return;
    this.told.add(reason);
    this.deps.notify(message);
  }

  private report(slot: Slot, f: CoreWriteFailure): void {
    this.deps.warn(`[CoreData] ${slot.key} on ${targetKey(slot.target)} was not saved: ${f.errorCode}: ${f.error}`);
    if (f.errorCode === 'PROJECT_CLOSING' || f.errorCode === 'NO_PROJECT') return; // the close's reset reports what is lost
    const why =
      f.errorCode === 'READ_ONLY'
        ? 'the project is read-only'
        : f.errorCode === 'MODEL_LIMIT_EXCEEDED'
          ? 'it is larger than a project can hold'
          : f.errorCode === 'ENGINE_BUSY' || f.errorCode === 'WRITER_BUSY'
            ? 'the engine stayed busy'
            : f.error;
    this.tell(f.errorCode, `A panel setting could not be saved (${why}).`);
  }
}

function isUndoPointer(details: unknown): boolean {
  return typeof details === 'object' && details !== null && (details as Record<string, unknown>).pointer === '/undo';
}

/** The read could not be completed: a key stayed `missing` (never read as absent: B1). */
export class EntityDataUnreadable extends Error {
  constructor(readonly keys: string[]) {
    super(`panel data could not be read (${keys.join(', ')}); try again`);
    this.name = 'EntityDataUnreadable';
  }
}

/**
 * Read keys of one target: what the app still holds unanswered wins (S4), then the core's latest accepted values
 * (`pending` keys carry the accepted request's value: honoured). B1: a key the core answers `missing` did not fit the
 * reply budget; it is asked for again, ALONE, up to MISSING_REFETCH_TRIES times, and if it still does not come the read
 * fails (`EntityDataUnreadable`): it is never read as absent, so a panel never writes its default over real data.
 */
export async function readEntityData(
  writer: CoreEntityDataWriter | null,
  target: DataTarget,
  keys: readonly string[]
): Promise<CoreWriteResult<Record<string, unknown>>> {
  const out: Record<string, unknown> = {};
  const ask = keys.filter((k) => {
    const local = writer?.localValue(target, k);
    if (local?.has) {
      out[k] = local.value;
      return false;
    }
    return true;
  });
  if (ask.length === 0) return { ok: true, data: out };
  const r = await coreAppDataClient().getEntityData(target, ask);
  if (!r.ok) return r;
  const unread: string[] = [];
  for (const k of ask) {
    if (r.data.missing.includes(k)) unread.push(k);
    else out[k] = r.data.values[k] ?? null;
  }
  const still: string[] = [];
  for (const k of unread) {
    let got = false;
    for (let i = 0; i < MISSING_REFETCH_TRIES && !got; i++) {
      const again = await coreAppDataClient().getEntityData(target, [k]);
      if (!again.ok) return again;
      if (!again.data.missing.includes(k)) {
        out[k] = again.data.values[k] ?? null;
        got = true;
      }
    }
    if (!got) still.push(k);
  }
  if (still.length > 0) {
    return { ok: false, errorCode: 'REPLY_TOO_LARGE', error: new EntityDataUnreadable(still).message, details: { missing: still }, retryable: true };
  }
  // S-655: the core's values get their field blobs back (the app's own unanswered values never hold a marker).
  const fromCore: Record<string, unknown> = {};
  for (const k of ask) fromCore[k] = out[k];
  const full = await rehydrateValues(fromCore);
  if (!full.ok) return full;
  return { ok: true, data: { ...out, ...full.data } };
}
