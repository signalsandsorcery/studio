/**
 * S-602: the Animate fake core (core-animate-fake.ts) as sas-engine-core l2-package 280f148+ answers S-599 (ADR 0006
 * amendment `0006-s599-derived-writes-amendment.md`, `crates/core/src/derived.rs`):
 *   - `stackSeq` (the seq of the latest stack line: a `Do`, an undo or a redo) on `project.snapshot`'s `undo` and on
 *     every `event.intentApplied`; derived lines never move it;
 *   - `derived: true` (+ `derivedBasis`) on `plugin.setSidechain` / `plugin.setMotion` / `track.setVolumeAutomation`:
 *     a line of actor `core:derived` that takes no stack entry and never clears redo; checks in the core's order:
 *     the stale guard (`DERIVED_STALE {stackSeq}`), the owner (`{success: false}`), the slot (`DERIVED_WOULD_CREATE
 *     {owner}`), the user fields (`-32602 {reason: derivedTouchesUserField, field}`; a Ducker may change its onsets,
 *     velocities and duck length, a Motion nothing), the lane's owner (`DERIVED_LANE_OWNED {trackId}`: a non-empty
 *     lane without `app.sasLaneDerived`); a derived lane write sets the key (non-empty) or clears it (empty);
 *   - D33-V: a user lane write of exactly the held lane is no line (`UNCHANGED`); a user lane write that changes it
 *     clears the key;
 *   - an undo or redo carries `undoes` / `redoes` and restores only the stack's state: the derived values written
 *     after the step stay (they are re-applied over the fake's whole-state restore).
 */

import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { CoreProjectClient } from '../../core-project-client';
import { FakeAnimateCore } from './core-animate-fake';

type Json = Record<string, unknown>;

export const LANE_DERIVED = 'app.sasLaneDerived';
export const DERIVED_ACTOR = 'core:derived';

const NOT_FIELDS = new Set(['trackId', 'actor', 'group', 'barQn', 'loopLengthQn', 'derived', 'derivedBasis']);
const DUCKER_DERIVED_FIELDS = new Set(['onsetsQn', 'onsetVels', 'duckLengthQn']);

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function lanePoints(raw: unknown): Array<{ time: number; db: number }> {
  return (Array.isArray(raw) ? (raw as Json[]) : [])
    .map((q, i) => ({ time: Number(q.time), db: Math.fround(Math.min(6, Math.max(-80, Number(q.db)))), i }))
    .sort((a, b) => a.time - b.time || a.i - b.i)
    .map(({ time, db }) => ({ time, db }));
}

export class FakeDerivedCore extends FakeAnimateCore {
  /** The seq of the latest stack line. */
  stackSeq = 3;
  /** Runs once before the next derived request's checks: another client's step landing between read and push. */
  onNextDerived: (() => void) | null = null;
  /** Every derived request (accepted or refused), in order. */
  readonly derivedCalls: Array<{ method: string; params: Json; answer: string }> = [];
  /** The derived lines written: each re-applied over an undo's or a redo's restore (they are not stack state). */
  private derivedOps: Array<{ seq: number; run: () => void }> = [];
  /** The seq each pending redo's undo was logged at (parallel to the base's redo stack). */
  private undoSeqs: number[] = [];

  projectClient(): CoreProjectClient {
    const base = super.projectClient();
    return {
      ...base,
      snapshot: async () => {
        if (!base.snapshot) return { ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'no snapshot (fake)' };
        const r = await base.snapshot();
        if (!r.ok) return r;
        const raw = r.data.raw as Json;
        return { ok: true, data: { ...r.data, raw: { ...raw, undo: { ...(raw.undo as Json), stackSeq: this.stackSeq } } } };
      },
    } as CoreProjectClient;
  }

  initialSnapshot(): Json {
    const s = super.initialSnapshot();
    return { ...s, undo: { depth: 0, redoDepth: 0, stackSeq: this.stackSeq } };
  }

  protected publish(name: string, params: Json): void {
    if (name === 'intentApplied' && params.actor !== DERIVED_ACTOR) this.stackSeq = Number(params.seq);
    super.publish(name, name === 'intentApplied' ? { ...params, stackSeq: this.stackSeq } : params);
  }

  /** D33-V and D33(g) point 2 on the user's lane writes. */
  protected apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    if (command === 'mix.setVolumeAutomation') {
      const t = this.track(String(p.strip));
      if (t) {
        const held = JSON.stringify(t.track.volumeAutomation ?? []);
        if (held === JSON.stringify(lanePoints(p.points))) return { ok: false, errorCode: 'UNCHANGED', error: 'unchanged' };
        const r = super.apply(command, p);
        const meta = t.track.meta as Json;
        if (!('ok' in r) && meta[LANE_DERIVED] === true) {
          delete meta[LANE_DERIVED];
          return { scope: [...r.scope, `track:${t.track.id}:meta`], result: r.result };
        }
        return r;
      }
    }
    return super.apply(command, p);
  }

  async coreIntentSubmit(params: Json): Promise<BridgeResult<unknown>> {
    const before = this.seq;
    const r = await super.coreIntentSubmit(params);
    if (r.ok && this.seq > before) this.undoSeqs = [];
    return r;
  }

  async coreIntentStep(undo: boolean, params: Json): Promise<BridgeResult<unknown>> {
    const r = await super.coreIntentStep(undo, params);
    if (!r.ok) return r;
    const data = r.data as Json;
    if (undo) {
      const steps = Array.isArray(data.steps) ? (data.steps as number[]) : [Number(data.undoes)];
      const first = Math.min(...steps);
      this.undoSeqs.push(this.seq);
      // The base restored the whole state before the step: the derived lines after it are not stack state.
      for (const op of this.derivedOps) if (op.seq > first) op.run();
    } else {
      const at = this.undoSeqs.pop() ?? this.seq;
      for (const op of this.derivedOps) if (op.seq > at) op.run();
    }
    return r;
  }

  private refuse(method: string, params: Json, errorCode: string, error: string, details: Json): BridgeResult<unknown> {
    this.derivedCalls.push({ method, params: clone(params), answer: errorCode === 'INVALID_PARAMS' ? String(details.reason) : errorCode });
    return { ok: false, errorCode, error, details };
  }

  private derivedLine(method: string, params: Json, scope: string[], run: () => void): BridgeResult<unknown> {
    run();
    this.seq++;
    this.derivedOps.push({ seq: this.seq, run });
    this.derivedCalls.push({ method, params: clone(params), answer: 'applied' });
    this.publish('intentApplied', { seq: this.seq, actor: DERIVED_ACTOR, command: method === 'track.setVolumeAutomation' ? 'intent.batch' : 'slot.setParams', scope });
    return { ok: true, data: { success: true } };
  }

  async coreHostingCall(method: string, params: Json): Promise<BridgeResult<unknown>> {
    if (params.derived !== true) return super.coreHostingCall(method, params);
    this.animateCalls.push({ method, params: clone(params) });
    if (this.onNextDerived) {
      const run = this.onNextDerived;
      this.onNextDerived = null;
      run();
    }
    if (typeof params.derivedBasis === 'number' && params.derivedBasis !== this.stackSeq) {
      return this.refuse(method, params, 'DERIVED_STALE', `derivedBasis ${params.derivedBasis} is not the document's stackSeq ${this.stackSeq}: derive again`, { stackSeq: this.stackSeq });
    }
    const t = this.track(String(params.trackId));
    if (!t) {
      this.derivedCalls.push({ method, params: clone(params), answer: 'noTrack' });
      return { ok: true, data: { success: false } };
    }
    const track = t.track;
    const id = String(track.id);
    if (method === 'track.setVolumeAutomation') {
      const points = lanePoints(params.points);
      const held = (track.volumeAutomation as Json[] | undefined) ?? [];
      const meta = track.meta as Json;
      if (held.length > 0 && meta[LANE_DERIVED] !== true) {
        return this.refuse(method, params, 'DERIVED_LANE_OWNED', `the lane of ${id} was drawn by the user`, { trackId: id });
      }
      if (JSON.stringify(held) === JSON.stringify(points)) {
        this.derivedCalls.push({ method, params: clone(params), answer: 'unchanged' });
        return { ok: true, data: { success: true } };
      }
      return this.derivedLine(method, params, [`track:${id}:volumeAutomation`, `track:${id}:meta`], () => {
        const now = this.track(id)?.track;
        if (!now) return;
        const m = now.meta as Json;
        if (points.length > 0) {
          now.volumeAutomation = clone(points);
          m[LANE_DERIVED] = true;
        } else {
          delete now.volumeAutomation;
          delete m[LANE_DERIVED];
        }
      });
    }
    const type = method === 'plugin.setSidechain' ? 'ducker' : 'motion';
    const chain = track.chain as Json[];
    const have = chain.find((x) => x.type === type);
    if (!have) return this.refuse(method, params, 'DERIVED_WOULD_CREATE', `a derived write creates no slot: ${id} has no ${type}`, { owner: id });
    const fields: Json = {};
    for (const [k, v] of Object.entries(params)) if (!NOT_FIELDS.has(k)) fields[k] = clone(v as Json);
    for (const [k, v] of Object.entries(fields)) {
      if (type === 'ducker' && DUCKER_DERIVED_FIELDS.has(k)) continue;
      if (JSON.stringify(have[k]) !== JSON.stringify(v)) {
        return this.refuse(method, params, 'INVALID_PARAMS', `derived (derivedTouchesUserField: ${k})`, { reason: 'derivedTouchesUserField', field: k });
      }
    }
    if (Object.entries(fields).every(([k, v]) => JSON.stringify(have[k]) === JSON.stringify(v))) {
      this.derivedCalls.push({ method, params: clone(params), answer: 'unchanged' });
      return { ok: true, data: { success: true } };
    }
    const slotId = String(have.id);
    return this.derivedLine(method, params, [`slot:${slotId}`], () => {
      const now = this.track(id)?.track;
      const slot = now ? (now.chain as Json[]).find((x) => x.id === slotId) : undefined;
      if (slot) Object.assign(slot, clone(fields));
    });
  }

  /** The bass track's Ducker onsets (or null). */
  duckerOnsets(trackId: string): number[] | null {
    const t = this.track(trackId);
    const d = t ? (t.track.chain as Json[]).find((x) => x.type === 'ducker') : undefined;
    return d && Array.isArray(d.onsetsQn) ? (d.onsetsQn as number[]) : null;
  }
}
