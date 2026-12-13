/**
 * One history (S-199, D-081) in the web's sync session:
 * - another device's batch reaches listeners with its exact inverse and who
 *   made it (the gateway's per-draft attribution);
 * - never a dead end: a push that diverged / is too far keeps this device's
 *   document as a proposal FIRST, then adopts the head and replays the
 *   pending edits — listing, in words, what no longer applies; a refused
 *   snapshot still adopts (said), an unreachable one adopts nothing;
 * - pushes wait for a gesture's end, then ~1.5 s;
 * - "Restore this version" is one batch of new ops whose inverse is the
 *   document before it.
 */
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import {
  applyOps,
  asArrangementId,
  canonicalJson,
  seedDoc,
  type ArrangementDoc,
  type DraftDocResponse,
  type InstanceId,
  type Op,
  type OpsResponse,
  type SceneCatalog,
  type SceneId,
  type TrackId,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { describeOp } from '../remoteChanges';
import { GESTURE_QUIET_MS, SyncHttpError, SyncSession, type RemoteChange, type Scheduler, type SyncTransport } from '../syncSession';

const CATALOG: SceneCatalog = {
  scenes: [
    { id: 'a' as SceneId, name: 'Verse', loopBars: 4, meter: '4/4' },
    { id: 'b' as SceneId, name: 'Chorus', loopBars: 8, meter: '4/4' },
  ],
  tracks: [
    { id: 'kick' as TrackId, name: 'kick1', homeSceneId: 'a' as SceneId },
    { id: 'lead' as TrackId, name: 'lead', homeSceneId: 'b' as SceneId },
  ],
};
const V = (s: string) => s as VariantId;
const I = (s: string) => s as InstanceId;
const T = (s: string) => s as TrackId;
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const SEED = seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });

/** A lineage d0, d1 … with attribution per draft; `forget()` makes our base unknown (diverged). */
class Gateway implements SyncTransport {
  drafts: Array<{ id: string; doc: ArrangementDoc; ops: Op[]; device?: string }> = [{ id: 'd0', doc: SEED, ops: [] }];
  calls: string[] = [];
  snapshots: ArrangementDoc[] = [];
  snapshotFails: Array<SyncHttpError> = [];
  docFails = 0;
  forgotten = new Set<string>();
  get head() {
    return this.drafts[this.drafts.length - 1];
  }
  other(ops: Op[], device = 'Mac'): void {
    const r = applyOps(this.head.doc, ops, { catalog: CATALOG });
    this.drafts.push({ id: `d${this.drafts.length}`, doc: r.doc!, ops: r.applied, device });
  }
  forget(id: string): void {
    this.forgotten.add(id);
  }
  async postOps(draftId: string, ops: Op[]): Promise<OpsResponse> {
    this.calls.push(`post ${draftId}`);
    if (draftId !== this.head.id) {
      const diverged = this.forgotten.has(draftId);
      const from = this.drafts.findIndex((d) => d.id === draftId);
      throw new SyncHttpError(
        409,
        { error: 'stale_head', head_draft_id: this.head.id, ops_since: diverged ? null : this.drafts.slice(from + 1).flatMap((d) => d.ops), diverged, too_far: false },
        'stale'
      );
    }
    this.other(ops, 'iPhone');
    return { changed: true, head_draft_id: this.head.id, applied: this.head.ops, dropped: [], doc_hash: sha(canonicalJson(this.head.doc)) } as unknown as OpsResponse;
  }
  async getDoc(draftId: string): Promise<DraftDocResponse> {
    this.calls.push(`doc ${draftId}`);
    if (this.docFails > 0) {
      this.docFails--;
      throw new SyncHttpError(0, null, 'Failed to fetch');
    }
    return { source: 'stored', draft_id: draftId, doc: this.drafts.find((d) => d.id === draftId)!.doc } as DraftDocResponse;
  }
  async sha256(text: string): Promise<string> {
    return sha(text);
  }
  async opsSince(draftId: string, ancestorId: string) {
    const from = this.drafts.findIndex((d) => d.id === ancestorId);
    const to = this.drafts.findIndex((d) => d.id === draftId);
    const batches = this.drafts.slice(from + 1, to + 1).map((d) => ({ draft_id: d.id, ops: d.ops, client_kind: d.device === 'Mac' ? 'desktop' : 'web', device_label: d.device ?? null }));
    return { ops: batches.flatMap((b) => b.ops), batches };
  }
  snapshot = async (doc: ArrangementDoc): Promise<unknown> => {
    this.calls.push('snapshot');
    const fail = this.snapshotFails.shift();
    if (fail) throw fail;
    this.snapshots.push(doc);
    return { draft_id: `p${this.snapshots.length}` };
  };
}

/** Timers that run when told, recording each delay. */
function clock(): { schedule: Scheduler; run: () => Promise<void>; delays: number[]; pending: () => number } {
  let timers: Array<() => void> = [];
  const delays: number[] = [];
  return {
    schedule: (fn, ms) => {
      timers.push(fn);
      delays.push(ms);
      return () => {
        timers = timers.filter((t) => t !== fn);
      };
    },
    run: async () => {
      const due = timers;
      timers = [];
      for (const fn of due) fn();
      for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    },
    delays,
    pending: () => timers.length,
  };
}

function setup() {
  const gateway = new Gateway();
  const timer = clock();
  const session = new SyncSession(
    { draftId: 'd0', doc: SEED },
    { transport: gateway, schedule: timer.schedule, catalog: CATALOG, snapshot: gateway.snapshot, describe: (op, doc) => describeOp(op, doc, CATALOG) }
  );
  const changes: RemoteChange[] = [];
  session.subscribeRemote((_ops, change) => change && changes.push(change));
  return { gateway, timer, session, changes };
}

const kickOff: Op = { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('kick'), play: 'off' };
const muteKick: Op = { op: 'set_track_mute', trackId: T('kick'), muted: true };

describe('another device’s batch', () => {
  it('arrives with its exact inverse and who made it', async () => {
    const { gateway, session, changes } = setup();
    gateway.other([kickOff, muteKick], 'Mac');
    await session.remoteHead('d1');
    expect(changes).toHaveLength(1);
    expect([changes[0].ops, changes[0].from, changes[0].headDraftId]).toEqual([[kickOff, muteKick], { client_kind: 'desktop', device_label: 'Mac' }, 'd1']);
    const undone = applyOps(session.snapshot().doc, changes[0].inverse, { catalog: CATALOG }).doc!;
    expect(canonicalJson(undone)).toBe(canonicalJson(SEED));
  });
});

describe('never a dead end', () => {
  it('a diverged push: this device’s document is kept as a proposal first, then the head is adopted and the edits replayed; what no longer applies is listed', async () => {
    const { gateway, session, timer, changes } = setup();
    session.edit([kickOff, { op: 'set_instance_label', instanceId: I('arr:i2'), label: 'Big chorus' }]);
    const mine = session.snapshot().doc;
    // Meanwhile the desktop deleted the chorus, and our base fell out of the lineage.
    gateway.other([{ op: 'delete_instance', instanceId: I('arr:i2') }], 'Mac');
    gateway.forget('d0');
    await timer.run();
    expect(gateway.calls).toEqual(['post d0', 'snapshot', 'doc d1', 'post d1']);
    expect(canonicalJson(gateway.snapshots[0])).toBe(canonicalJson(mine));
    const snap = session.snapshot();
    expect([snap.status, snap.pending]).toEqual(['synced', []]);
    expect(gateway.head.doc.variants[V('arr:v1')].layers[T('kick')]?.play).toBe('off'); // the edit that still applies landed
    expect(snap.notes).toEqual([
      'This arrangement changed elsewhere in a way your edits can’t merge into, so your version is saved as a proposal — nothing is lost. Your edits are replayed on the latest version.',
      'Some of your edits no longer apply after the desktop’s changes and were dropped (1): renaming a section.',
    ]);
    // What the other side changed is known (the difference), for undo and the flash.
    expect(changes.map((c) => c.ops.map((o) => o.op))).toEqual([['delete_instance', 'delete_variant']]);
  });

  it('a refused snapshot (too many kept) still adopts the head — and says so', async () => {
    const { gateway, session, timer } = setup();
    gateway.snapshotFails.push(new SyncHttpError(429, { error: 'too_many_snapshots' }, 'too many'));
    session.edit([kickOff]);
    gateway.other([muteKick], 'Mac');
    gateway.forget('d0');
    await timer.run();
    expect(gateway.calls).toEqual(['post d0', 'snapshot', 'doc d1', 'post d1']);
    expect(session.snapshot().status).toBe('synced');
    expect(session.snapshot().notes[0]).toBe('Your version couldn’t be saved as a proposal (too_many_snapshots); your edits are replayed on the latest version.');
  });

  it('offline at the snapshot or the head: nothing is adopted, the edits wait; the retry keeps the document once', async () => {
    const { gateway, session, timer } = setup();
    gateway.snapshotFails.push(new SyncHttpError(0, null, 'Failed to fetch'));
    session.edit([kickOff]);
    gateway.other([muteKick], 'Mac');
    gateway.forget('d0');
    await timer.run();
    let snap = session.snapshot();
    expect([snap.status, snap.baseDraftId, snap.pending]).toEqual(['offline', 'd0', [kickOff]]);
    // Back online, but the head read fails once more: the snapshot isn't sent twice.
    gateway.docFails = 1;
    await timer.run();
    await timer.run();
    snap = session.snapshot();
    expect(gateway.calls.filter((c) => c === 'snapshot')).toHaveLength(2); // the failed one, then the kept one
    expect(gateway.snapshots).toHaveLength(1);
    expect([snap.status, snap.pending]).toEqual(['synced', []]);
  });
});

describe('pushes wait for the gesture', () => {
  it('held: an edit schedules nothing; released: one push ~1.5 s later', async () => {
    const { gateway, session, timer } = setup();
    session.hold();
    session.edit([kickOff]);
    expect(timer.pending()).toBe(0);
    session.release();
    expect([timer.pending(), timer.delays.at(-1)]).toEqual([1, GESTURE_QUIET_MS]);
    await timer.run();
    expect(gateway.calls).toEqual(['post d0']);
  });

  it('an edit outside a gesture also waits ~1.5 s', () => {
    const { session, timer } = setup();
    session.edit([kickOff]);
    expect(timer.delays).toEqual([GESTURE_QUIET_MS]);
  });
});

describe('restore a version', () => {
  it('one batch of new ops; its inverse is the document before it', async () => {
    const { session } = setup();
    session.edit([kickOff, muteKick, { op: 'set_instance_label', instanceId: I('arr:i1'), label: 'Intro' }]);
    const before = session.snapshot().doc;
    const restored = session.restore(SEED);
    expect(restored.dropped).toEqual([]);
    expect(canonicalJson(session.snapshot().doc)).toBe(canonicalJson(SEED));
    expect(canonicalJson(applyOps(session.snapshot().doc, restored.inverse, { catalog: CATALOG }).doc)).toBe(canonicalJson(before));
    // Already that version: nothing to do.
    expect(session.restore(SEED).ops).toEqual([]);
  });

  it('a version restore brings its scene levels back too (S-270)', () => {
    const { session } = setup();
    session.edit([{ op: 'set_scene_gain', sceneId: 'a' as SceneId, gain: { gainDb: 4, source: 'kick-match' } }]);
    expect(session.snapshot().doc.sceneGains).toEqual({ a: { gainDb: 4, source: 'kick-match' } });
    session.restore(SEED);
    expect(session.snapshot().doc.sceneGains).toBeUndefined();
  });

  it('a version restore brings its take picks back too (S-319)', () => {
    const { session } = setup();
    const id = Object.keys(SEED.instances).sort()[0] as InstanceId;
    session.edit([{ op: 'set_instance_alt_pick', instanceId: id, groupId: 'g_vox', order: 1 }]);
    expect(session.snapshot().doc.instances[id].altPicks).toEqual({ g_vox: 1 });
    expect(session.restore(SEED).ops).toEqual([{ op: 'set_instance_alt_pick', instanceId: id, groupId: 'g_vox', order: null }]);
    expect(session.snapshot().doc.instances[id].altPicks).toBeUndefined();
  });

  it('a version restore brings its row order back too (S-284)', () => {
    const { session } = setup();
    session.edit([{ op: 'set_scene_order', order: ['b' as SceneId, 'a' as SceneId] }]);
    expect(session.snapshot().doc.layout).toEqual({ sceneOrder: ['b', 'a'] });
    expect(session.restore(SEED).ops).toEqual([{ op: 'set_scene_order', order: null }]);
    expect(session.snapshot().doc.layout).toBeUndefined();
  });
});
