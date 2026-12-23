/**
 * S-649: the hosting fake mirrors the Core scene duplicate and move contract (ADR 0006 D34)
 * for the scene tools:
 *   - `scene.duplicate {sourceSceneId, newName, targetDeckId, index, actor, group}` (`facade.rs` build_scene_duplicate):
 *     ONE `scene.insert` of a copy with fresh ids (each track "<name> (copy)", its meta kept) at `index` among the
 *     deck's user scenes (absent: 0), as the request's actor and group, without its recordings; `{sceneId, name}`. An index past the deck is
 *     the model's `/index` refusal;
 *   - D34(f): a `track.move` to another scene of a track in `layered` (an arrangement layer names it) is `TRACK_IN_USE
 *     {layers}`, nothing applied.
 * Nothing here opens a socket or touches the disk.
 */

import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import { FakeHostingCore } from './core-hosting-fake';

type Json = Record<string, unknown>;

function fail(errorCode: string, error: string, details?: unknown): BridgeResult<unknown> {
  return { ok: false, errorCode, error, ...(details !== undefined ? { details } : {}) };
}

export class FakeSceneCopyCore extends FakeHostingCore {
  /** Tracks an arrangement layer references (variant `v1`). */
  readonly layered = new Set<string>();
  /** Every `scene.duplicate` request, in order. */
  readonly duplicates: Json[] = [];
  private copies = 0;

  private fresh(): string {
    this.copies++;
    return `bbbbbbbb-bbbb-4bbb-8bbb-${String(this.copies).padStart(12, '0')}`;
  }

  protected apply(command: string, p: Json): { scope: string[]; result: Json } | BridgeResult<unknown> {
    if (command === 'track.move' && this.layered.has(String(p.trackId))) {
      const from = this.track(String(p.trackId));
      if (from && from.scene.id !== p.sceneId) {
        return fail('TRACK_IN_USE', `TRACK_IN_USE {"layers":[{"trackId":"${String(p.trackId)}","variantId":"v1"}]}`, {
          layers: [{ variantId: 'v1', trackId: p.trackId }],
        });
      }
    }
    if (command === 'audioClip.insert') {
      const at = this.track(String(p.trackId));
      if (!at) return fail('NOT_FOUND', `NOT_FOUND ${String(p.trackId)}`);
      (at.track.audioClips as Json[]).splice(Number(p.index), 0, p.clip as Json);
      return { scope: [String(p.trackId)], result: { clipId: (p.clip as Json).id } };
    }
    return super.apply(command, p);
  }

  async coreHostingCall(method: string, params: Json): Promise<BridgeResult<unknown>> {
    if (method !== 'scene.duplicate') return super.coreHostingCall(method, params);
    this.duplicates.push(JSON.parse(JSON.stringify(params)) as Json);
    if (this.failNextFacade && this.failNextFacade.method === method) {
      const f = this.failNextFacade;
      this.failNextFacade = null;
      return f.errorCode ? fail(f.errorCode, f.error, f.details) : { ok: false, error: f.error };
    }
    const src = this.scene(String(params.sourceSceneId ?? ''));
    if (!src) return fail('ENGINE_ERROR', 'Failed to duplicate scene');
    const deck = (this.project.decks as Array<{ id: string; scenes: Json[] }>).find((d) => d.id === (params.targetDeckId ?? 'loop-a'));
    if (!deck) return fail('ENGINE_ERROR', 'Failed to duplicate scene');
    const users = deck.scenes.filter((s) => !('app.sasDeckClone' in ((s.meta as Json | undefined) ?? {}))).length;
    const index = params.index === undefined ? 0 : Number(params.index);
    if (!Number.isInteger(index) || index < 0 || index > users) return fail('INVALID_PARAMS', `Invalid params: /index: ${index} > ${users} scenes`, { pointer: '/index' });
    const id = this.fresh();
    const tracks = (src.tracks as Json[]).map((t) => ({ ...JSON.parse(JSON.stringify(t)) as Json, id: this.fresh(), name: `${String(t.name)} (copy)`, clipId: this.fresh(), audioClips: [] }));
    const scene = { ...JSON.parse(JSON.stringify(src)) as Json, id, name: String(params.newName), tracks, buses: [] };
    const r = await this.coreIntentSubmit({
      command: 'scene.insert',
      params: { deckId: deck.id, index, scene },
      actor: params.actor,
      ...(typeof params.group === 'string' ? { group: params.group } : {}),
    });
    if (!r.ok) return r;
    if (this.failAfterCopy) {
      this.failNext = this.failAfterCopy;
      this.failAfterCopy = null;
    }
    return { ok: true, data: { sceneId: id, name: params.newName } };
  }
}
