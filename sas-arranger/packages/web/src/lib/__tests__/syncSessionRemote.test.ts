/**
 * The session reports another device's edits (S-197): a fast-forward via
 * ops-since hands their ops to per-device undo; a rebase on stale_head too;
 * a head re-read whole (no ops-since, too far) reports the difference
 * (S-199: replaceDocOps, so the fields are known even then).
 */
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import {
  applyOps,
  canonicalJson,
  type ArrangementDoc,
  type DraftDocResponse,
  type Op,
  type OpsResponse,
  type SceneCatalog,
  type SceneId,
  type TrackId,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { SyncHttpError, SyncSession, type Scheduler, type SyncTransport } from '../syncSession';

const CATALOG: SceneCatalog = {
  scenes: [{ id: 'a' as SceneId, name: 'verse', loopBars: 4, meter: '4/4' }],
  tracks: [
    { id: 'kick' as TrackId, homeSceneId: 'a' as SceneId },
    { id: 'bass' as TrackId, homeSceneId: 'a' as SceneId },
  ],
};
const T = (s: string) => s as TrackId;
const SEED: ArrangementDoc = applyOps(null, [
  { op: 'create_arrangement', arrangementId: 'arr' as never, projectId: 'p', name: 'A' },
  { op: 'insert_instance', instanceId: 'i1' as never, orderKey: 'a0', newVariant: { variantId: 'v1' as VariantId, sceneId: 'a' as SceneId, lengthBars: 4, newLayers: 'on' } },
]).doc!;

class Gateway implements SyncTransport {
  drafts: Array<{ id: string; doc: ArrangementDoc; ops: Op[] }> = [{ id: 'd0', doc: SEED, ops: [] }];
  withOpsSince = true;
  get head() {
    return this.drafts[this.drafts.length - 1];
  }
  other(ops: Op[]): void {
    const r = applyOps(this.head.doc, ops, { catalog: CATALOG });
    this.drafts.push({ id: `d${this.drafts.length}`, doc: r.doc!, ops: r.applied });
  }
  async postOps(draftId: string, ops: Op[]): Promise<OpsResponse> {
    if (draftId !== this.head.id) {
      const from = this.drafts.findIndex((d) => d.id === draftId);
      throw new SyncHttpError(409, { error: 'stale_head', head_draft_id: this.head.id, ops_since: this.drafts.slice(from + 1).flatMap((d) => d.ops), diverged: false, too_far: false }, 'stale');
    }
    this.other(ops);
    return { changed: true, head_draft_id: this.head.id, applied: this.head.ops, dropped: [], doc_hash: createHash('sha256').update(canonicalJson(this.head.doc)).digest('hex') } as unknown as OpsResponse;
  }
  async getDoc(draftId: string): Promise<DraftDocResponse> {
    return { source: 'stored', draft_id: draftId, doc: this.drafts.find((d) => d.id === draftId)!.doc } as DraftDocResponse;
  }
  async sha256(text: string): Promise<string> {
    return createHash('sha256').update(text).digest('hex');
  }
  get opsSince(): SyncTransport['opsSince'] {
    if (!this.withOpsSince) return undefined;
    return async (draftId: string, ancestorId: string) => {
      const from = this.drafts.findIndex((d) => d.id === ancestorId);
      const to = this.drafts.findIndex((d) => d.id === draftId);
      return { ops: this.drafts.slice(from + 1, to + 1).flatMap((d) => d.ops) };
    };
  }
}

const manual = (): { schedule: Scheduler; run(): void } => {
  let fn: (() => void) | null = null;
  return { schedule: (f) => ((fn = f), () => (fn = null)), run: () => fn?.() };
};
const mute: Op = { op: 'set_track_mute', trackId: T('kick'), muted: true };
const solo: Op = { op: 'set_track_solo', trackId: T('bass'), soloed: true };

describe('remote edits reach per-device undo', () => {
  it('a fast-forward via ops-since reports their ops', async () => {
    const gw = new Gateway();
    const session = new SyncSession({ draftId: 'd0', doc: SEED }, { transport: gw, schedule: manual().schedule, catalog: CATALOG });
    const seen: Array<Op[] | null> = [];
    session.subscribeRemote((ops) => seen.push(ops));
    gw.other([mute]);
    await session.remoteHead('d1');
    expect(seen).toEqual([[mute]]);
    expect(session.snapshot().doc.trackStates).toEqual({ kick: { muted: true } });
  });

  it('without ops-since the head is re-read whole: its difference, field for field (S-199)', async () => {
    const gw = new Gateway();
    gw.withOpsSince = false;
    const session = new SyncSession({ draftId: 'd0', doc: SEED }, { transport: gw, schedule: manual().schedule, catalog: CATALOG });
    const seen: Array<Op[] | null> = [];
    session.subscribeRemote((ops) => seen.push(ops));
    gw.other([mute]);
    await session.remoteHead('d1');
    expect(seen).toEqual([[mute]]);
  });

  it('a re-read whole: a change inside a scene\'s content arrives as that content, with its exact inverse', async () => {
    const gw = new Gateway();
    gw.withOpsSince = false;
    const session = new SyncSession({ draftId: 'd0', doc: SEED }, { transport: gw, schedule: manual().schedule, catalog: CATALOG });
    const seen: Array<{ ops: Op[] | null; inverse: Op[] | undefined }> = [];
    session.subscribeRemote((ops, change) => seen.push({ ops, inverse: change?.inverse }));
    gw.other([{ op: 'set_layer_play', variantId: 'v1' as VariantId, trackId: T('bass'), play: 'off' }]);
    await session.remoteHead('d1');
    expect(seen.map((s) => s.ops?.map((o) => o.op))).toEqual([['put_variant']]);
    // Its inverse puts the content back exactly.
    const undone = applyOps(session.snapshot().doc, seen[0].inverse!, { catalog: CATALOG }).doc!;
    expect(canonicalJson(undone)).toBe(canonicalJson(SEED));
  });

  it('a rebase on stale_head reports the other device\'s ops, then lands ours after them', async () => {
    const gw = new Gateway();
    const timer = manual();
    const session = new SyncSession({ draftId: 'd0', doc: SEED }, { transport: gw, schedule: timer.schedule, catalog: CATALOG });
    const seen: Array<Op[] | null> = [];
    session.subscribeRemote((ops) => seen.push(ops));
    session.edit([solo]);
    gw.other([mute]);
    await session.flush();
    expect(seen).toEqual([[mute]]);
    expect(gw.head.doc.trackStates).toEqual({ kick: { muted: true }, bass: { soloed: true } });
  });
});
