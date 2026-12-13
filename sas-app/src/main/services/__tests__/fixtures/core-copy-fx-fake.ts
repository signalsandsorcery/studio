/**
 * S-647: the hosting fake core plus the core's `track.copyFxFrom` (sas-engine-core `l2-package`, S-633:
 * `crates/core/src/copy_fx.rs`, ADR 0006 amendment CF1-CF9), as it answers on the wire:
 *   - `{trackId, sourceTrackId, actor, group}`; a missing id is -32602 `trackId is required` / `sourceTrackId is
 *     required`; a dest that is not a track `TRACK_NOT_FOUND {trackId}`; the same track `SAME_TRACK`; a frozen dest
 *     (`dormant`, or `app.freeze` in its meta) `TRACK_FROZEN {trackId}`; an unknown source the empty result;
 *   - the plan: chain[0] when it is an instrument and every built-in are `skipped` (by type); an External whose class
 *     the scan index does not know is `missing` (its identifier as the name); the others are copied in source order,
 *     enabled as on the source, their `stateRef` shared (`state: stored`), `live` for a slot in `movedSlots` (a fresh
 *     ref minted), `none` with no ref;
 *   - ONE `intent.batch` of `slot.insert` at the dest chain's end, as the request's actor and group (one undo step);
 *     nothing copyable writes nothing and the reply carries no `seq`.
 * `failNextFacade` (the parent's) injects the waits' refusals (`DOCUMENT_CHANGED`, `ENGINE_BUSY {retryable}`).
 * Nothing here opens a socket or touches the disk.
 */

import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import { FakeHostingCore } from './core-hosting-fake';

type Json = Record<string, unknown>;

export const COPY_FX_METHOD = 'track.copyFxFrom';

function fail(errorCode: string, error: string, details?: unknown): BridgeResult<unknown> {
  return { ok: false, errorCode, error, ...(details !== undefined ? { details } : {}) };
}

export class FakeCopyFxCore extends FakeHostingCore {
  /** Source slots whose live state moved since their last capture (the copy reads them live). */
  readonly movedSlots = new Set<string>();
  /** Answer this body instead of the real reply (once): a malformed reply. */
  replyOverride: unknown = undefined;
  private copiesMinted = 0;

  private isInstrumentSlot(s: Json): boolean {
    return s.type === 'sampler' || (s.type === 'external' && [...this.scanIndex.values()].some((v) => v.instrument && v.classId === s.identifier));
  }

  private knowsClass(classId: unknown): boolean {
    return [...this.scanIndex.values()].some((v) => v.classId === classId);
  }

  private mintCopy(): string {
    this.copiesMinted++;
    return `eeeeeeee-eeee-4eee-8eee-${String(this.copiesMinted).padStart(12, '0')}`;
  }

  async coreHostingCall(method: string, params: Json): Promise<BridgeResult<unknown>> {
    if (method !== COPY_FX_METHOD) return super.coreHostingCall(method, params);
    const r = await this.copyFx(method, params);
    // As the parent: applied, then the transport gave up (`timeoutAfterApply`).
    if (this.timeoutAfterApply.delete(method)) return fail('RPC_TIMEOUT', `'${method}' timed out (it may already have been applied)`);
    return r;
  }

  private async copyFx(method: string, params: Json): Promise<BridgeResult<unknown>> {
    this.hosting.push({ method, params: JSON.parse(JSON.stringify(params)) as Json });
    if (this.failNextFacade && this.failNextFacade.method === method) {
      const f = this.failNextFacade;
      this.failNextFacade = null;
      return f.errorCode ? fail(f.errorCode, f.error, f.details) : { ok: false, error: f.error };
    }
    if (this.replyOverride !== undefined) {
      const body = this.replyOverride;
      this.replyOverride = undefined;
      return { ok: true, data: body };
    }
    if (typeof params.trackId !== 'string') return fail('INVALID_PARAMS', 'Invalid params: trackId is required');
    if (typeof params.sourceTrackId !== 'string') return fail('INVALID_PARAMS', 'Invalid params: sourceTrackId is required');
    const dest = this.track(params.trackId);
    if (!dest) return fail('TRACK_NOT_FOUND', `Track not found: ${params.trackId}`, { trackId: params.trackId });
    const meta = (dest.track.meta ?? {}) as Json;
    if (dest.track.dormant === true || meta['app.freeze'] !== undefined) return fail('TRACK_FROZEN', `Track ${params.trackId} is frozen`, { trackId: params.trackId });
    if (params.sourceTrackId === params.trackId) return fail('SAME_TRACK', 'A track cannot copy its own effects', { trackId: params.trackId });
    const source = this.track(params.sourceTrackId);
    if (!source) return { ok: true, data: { success: true, copied: [], missing: [], skipped: [] } };

    const chain = source.track.chain as Json[];
    const skipped: Json[] = [];
    const missing: string[] = [];
    const plan: Array<{ from: Json; slot: Json; state: 'live' | 'stored' | 'none' }> = [];
    chain.forEach((s, i) => {
      if (i === 0 && this.isInstrumentSlot(s)) return void skipped.push({ sourceSlotId: s.id, type: 'instrument' });
      if (s.type !== 'external') return void skipped.push({ sourceSlotId: s.id, type: s.type });
      if (this.isInstrumentSlot(s)) return void skipped.push({ sourceSlotId: s.id, type: 'instrument' });
      if (!this.knowsClass(s.identifier)) return void missing.push(String(s.identifier ?? 'plugin'));
      const live = this.movedSlots.has(String(s.id));
      const ref = live ? `plugin-state/live-${String(s.id)}.sasp` : (s.stateRef ?? null);
      const state = live ? 'live' : ref ? 'stored' : 'none';
      const slot: Json = { ...JSON.parse(JSON.stringify(s)) as Json, id: this.mintCopy(), stateRef: ref };
      plan.push({ from: s, slot, state });
    });
    if (plan.length === 0) return { ok: true, data: { success: true, copied: [], missing, skipped } };
    const end = (dest.track.chain as Json[]).length;
    const intents = plan.map((p, k) => ({ command: 'slot.insert', params: { owner: params.trackId, index: end + k, slot: p.slot } }));
    const r = await this.coreIntentSubmit({ command: 'intent.batch', params: { intents }, actor: params.actor, ...(typeof params.group === 'string' ? { group: params.group } : {}), _via: method });
    if (!r.ok) return r;
    const seq = (r.data as Json).seq;
    const copied = plan.map((p, k) => ({
      sourceSlotId: p.from.id,
      slotId: p.slot.id,
      index: end + k,
      name: String(p.from.identifier),
      enabled: p.slot.enabled,
      state: p.state,
    }));
    return { ok: true, data: { success: true, copied, missing, skipped, seq } };
  }
}
