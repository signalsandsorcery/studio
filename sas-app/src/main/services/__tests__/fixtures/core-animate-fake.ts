/**
 * S-592: the hosting fake core plus the three methods the Animate panel drives on a TRACK, as sas-engine-core
 * `l2-package` a468c3d answers them:
 *   - `plugin.setMotion` / `plugin.setSidechain` (`crates/core/src/builtins.rs` find-or-create): the track's first
 *     slot of the kind gets the fields through one `slot.setParams`, a track with none gets a whole slot through one
 *     `slot.insert` at the chain's end; a write that would change nothing is NO intent; `{success: true}` (the Ducker
 *     also `onsetCount`); a track that is not one: `{success: false}`;
 *   - `track.setVolumeAutomation {trackId, points}` (`facade.rs`): ONE `mix.setVolumeAutomation` (the whole lane
 *     replaced, empty clears; points clamped to [-80, +6] dB as f32, stably sorted), ALWAYS an intent, even when the
 *     lane is unchanged (the model has no unchanged check there); the snapshot carries `volumeAutomation` only when
 *     the lane holds points.
 * Each runs as the request's actor and group. Nothing here opens a socket or touches the disk.
 */

import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import { FakeHostingCore } from './core-hosting-fake';

type Json = Record<string, unknown>;

function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

const NOT_FIELDS = new Set(['trackId', 'actor', 'group', 'barQn', 'loopLengthQn']);

export class FakeAnimateCore extends FakeHostingCore {
  /** Every Animate method call (plugin.setMotion / plugin.setSidechain / track.setVolumeAutomation), in order. */
  readonly animateCalls: Array<{ method: string; params: Json }> = [];

  protected apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    if (command === 'mix.setVolumeAutomation') {
      const t = this.track(String(p.strip));
      if (!t) return { ok: false, errorCode: 'NOT_FOUND', error: 'no strip', details: { kind: 'strip', value: p.strip } };
      const points = clone((p.points as Json[]) ?? []);
      if (points.length > 0) t.track.volumeAutomation = points;
      else delete t.track.volumeAutomation;
      return { scope: [`track:${String(p.strip)}:volumeAutomation`], result: {} };
    }
    return super.apply(command, p);
  }

  private submitAs(method: string, params: Json, command: string, p: Json): Promise<BridgeResult<unknown>> {
    return this.coreIntentSubmit({ command, params: p, actor: params.actor, ...(typeof params.group === 'string' ? { group: params.group } : {}), _via: method });
  }

  async coreHostingCall(method: string, params: Json): Promise<BridgeResult<unknown>> {
    if (method !== 'plugin.setMotion' && method !== 'plugin.setSidechain' && method !== 'track.setVolumeAutomation') return super.coreHostingCall(method, params);
    this.animateCalls.push({ method, params: clone(params) });
    this.hosting.push({ method, params: clone(params) });
    const t = this.track(String(params.trackId));
    if (!t) return { ok: true, data: { success: false } };
    if (method === 'track.setVolumeAutomation') {
      const points = (Array.isArray(params.points) ? (params.points as Json[]) : [])
        .map((q, i) => ({ time: Number(q.time), db: Math.fround(Math.min(6, Math.max(-80, Number(q.db)))), i }))
        .sort((a, b) => a.time - b.time || a.i - b.i)
        .map(({ time, db }) => ({ time, db }));
      const r = await this.submitAs(method, params, 'mix.setVolumeAutomation', { strip: t.track.id, points });
      return r.ok ? { ok: true, data: { success: true } } : r;
    }
    const type = method === 'plugin.setSidechain' ? 'ducker' : 'motion';
    const fields: Json = {};
    for (const [k, v] of Object.entries(params)) if (!NOT_FIELDS.has(k)) fields[k] = clone(v as Json);
    const chain = t.track.chain as Json[];
    const have = chain.find((x) => x.type === type);
    const answer = { success: true, ...(type === 'ducker' ? { onsetCount: Array.isArray(params.onsetsQn) ? params.onsetsQn.length : 0 } : {}) };
    if (have) {
      const same = Object.entries(fields).every(([k, v]) => JSON.stringify(have[k]) === JSON.stringify(v));
      if (same) return { ok: true, data: answer }; // builtins.rs: a write that would change nothing is no intent
      const r = await this.submitAs(method, params, 'slot.setParams', { slotId: have.id, params: fields });
      return r.ok ? { ok: true, data: answer } : r;
    }
    const r = await this.submitAs(method, params, 'slot.insert', { owner: t.track.id, index: chain.length, slot: { type, enabled: true, ...fields } });
    return r.ok ? { ok: true, data: answer } : r;
  }

  /** The Animate calls of one method. */
  animateOf(method: string): Json[] {
    return this.animateCalls.filter((c) => c.method === method).map((c) => c.params);
  }
}
