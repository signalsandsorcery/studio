/**
 * The companion's CAS sync against a fake gateway that behaves like S-064 /
 * S-075: a lineage of drafts, `applyOps` on the head only, 409 stale_head
 * with ops_since (null when diverged / too far), doc_hash over canonical
 * JSON, a null parent_draft_id for a no-op against the root.
 */
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import {
  applyOps,
  asArrangementId,
  canonicalJson,
  CONTRACT_VERSION,
  seedDoc,
  type ArrangementDoc,
  type InstanceId,
  type Op,
  type OpsResponse,
  type SceneCatalog,
  type SceneId,
  type TrackId,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { SyncHttpError, SyncSession, type Scheduler, type SyncTransport } from '../syncSession';

const CATALOG: SceneCatalog = {
  scenes: [
    { id: 'a' as SceneId, name: 'verse', loopBars: 4, meter: '4/4' },
    { id: 'b' as SceneId, name: 'chorus', loopBars: 8, meter: '4/4' },
  ],
  tracks: [
    { id: 'kick' as TrackId, homeSceneId: 'a' as SceneId },
    { id: 'lead' as TrackId, homeSceneId: 'b' as SceneId },
  ],
};
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const V = (s: string) => s as VariantId;
const I = (s: string) => s as InstanceId;
const T = (s: string) => s as TrackId;

/** A one-lineage gateway: drafts d0, d1 … each a doc; the head moves only by CAS. */
class FakeGateway implements SyncTransport {
  drafts: Array<{ id: string; doc: ArrangementDoc; ops: Op[] }>;
  failNext: Array<SyncHttpError | 'network'> = [];
  /** The next stale_head names no head (S-075: null "in theory"). */
  headlessNext = false;
  /** Drafts further behind than this answer too_far (the gateway: 200). */
  tooFar = 200;
  calls: string[] = [];
  constructor(doc: ArrangementDoc) {
    this.drafts = [{ id: 'd0', doc, ops: [] }];
  }
  get head() {
    return this.drafts[this.drafts.length - 1];
  }
  /** The desktop pushes first. */
  desktop(ops: Op[]): void {
    const result = applyOps(this.head.doc, ops, { catalog: CATALOG });
    this.drafts.push({ id: `d${this.drafts.length}`, doc: result.doc!, ops: result.applied });
  }
  async postOps(draftId: string, ops: Op[], version: string): Promise<OpsResponse> {
    this.calls.push(`post ${draftId} ${ops.length}`);
    const fail = this.failNext.shift();
    if (fail === 'network') throw new SyncHttpError(0, null, 'Failed to fetch');
    if (fail) throw fail;
    if (version !== CONTRACT_VERSION) throw new SyncHttpError(409, { error: 'update_required' }, 'update required');
    const index = this.drafts.findIndex((d) => d.id === draftId);
    if (draftId !== this.head.id) {
      const diverged = index < 0;
      const tooFar = !diverged && this.drafts.length - 1 - index > this.tooFar;
      const since = diverged || tooFar ? null : this.drafts.slice(index + 1).flatMap((d) => d.ops);
      const head = this.headlessNext ? null : this.head.id;
      this.headlessNext = false;
      throw new SyncHttpError(409, { error: 'stale_head', head_draft_id: head, ops_since: since, diverged, too_far: tooFar }, 'stale head');
    }
    const result = applyOps(this.head.doc, ops, { catalog: CATALOG });
    const changed = result.applied.length > 0;
    if (changed) this.drafts.push({ id: `d${this.drafts.length}`, doc: result.doc!, ops: result.applied });
    return {
      changed,
      draft_id: this.head.id,
      head_draft_id: this.head.id,
      // A no-op against the root writes nothing: no parent (S-075).
      parent_draft_id: changed ? draftId : index > 0 ? this.drafts[index - 1].id : null,
      arrangement_id: 'arr',
      bundle_id: 'b',
      doc_hash: sha(canonicalJson(this.head.doc)),
      contract_version: CONTRACT_VERSION,
      preview_status: 'pending',
      applied: result.applied,
      dropped: result.dropped,
    };
  }
  async getDoc(draftId: string) {
    this.calls.push(`doc ${draftId}`);
    const draft = this.drafts.find((d) => d.id === draftId)!;
    return { source: 'stored' as const, draft_id: draftId, doc: draft.doc };
  }
  async sha256(text: string) {
    return sha(text);
  }
}

/** A manual clock: timers run only when the test says so. */
function manualClock(): { schedule: Scheduler; run: () => Promise<void>; pending: () => number } {
  let timers: Array<() => void> = [];
  return {
    schedule: (fn) => {
      timers.push(fn);
      return () => {
        timers = timers.filter((t) => t !== fn);
      };
    },
    run: async () => {
      const due = timers;
      timers = [];
      for (const fn of due) fn();
      await new Promise((r) => setTimeout(r, 0));
    },
    pending: () => timers.length,
  };
}

function setup() {
  const doc = seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
  const gateway = new FakeGateway(doc);
  const clock = manualClock();
  const session = new SyncSession({ draftId: 'd0', doc }, { transport: gateway, schedule: clock.schedule, catalog: CATALOG });
  return { gateway, clock, session };
}

const kickOff: Op = { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('kick'), play: 'off' };
const leadMask: Op = { op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('lead'), play: { mask: '11110000' } };

describe('SyncSession', () => {
  it('applies an edit locally at once, then pushes the queue as ONE batch after the debounce', async () => {
    const { gateway, clock, session } = setup();
    session.edit([kickOff]);
    session.edit([leadMask]);
    expect(session.snapshot().status).toBe('pending');
    expect(session.snapshot().doc.variants[V('arr:v1')].layers[T('kick')]).toEqual({ play: 'off' });
    expect(gateway.calls).toEqual([]);
    await clock.run();
    await session.flush();
    expect(gateway.calls).toEqual(['post d0 2']);
    const snap = session.snapshot();
    expect([snap.status, snap.baseDraftId, snap.pending]).toEqual(['synced', 'd1', []]);
    expect(snap.doc).toStrictEqual(gateway.head.doc);
  });

  it('keeps edits made while a push is in flight, and sends them next', async () => {
    const { gateway, session } = setup();
    session.edit([kickOff]);
    const first = session.flush();
    session.edit([leadMask]);
    await first;
    expect(session.snapshot().pending).toHaveLength(1);
    await session.flush();
    expect(gateway.calls).toEqual(['post d0 1', 'post d1 1']);
    expect(session.snapshot().doc).toStrictEqual(gateway.head.doc);
  });

  it('rebases onto a head the desktop moved (409 stale_head → ops_since), then lands', async () => {
    const { gateway, session } = setup();
    gateway.desktop([{ op: 'move_instance', instanceId: I('arr:i2'), orderKey: 'Zz' }]);
    session.edit([kickOff]);
    await session.flush();
    expect(gateway.calls).toEqual(['post d0 1', 'post d1 1']);
    const snap = session.snapshot();
    expect([snap.status, snap.baseDraftId]).toEqual(['synced', 'd2']);
    expect(snap.doc).toStrictEqual(gateway.head.doc);
    expect(snap.doc.instances[I('arr:i2')].orderKey).toBe('Zz'); // the desktop's move survived
    expect(snap.notes).toEqual([]);
  });

  it('drops (with a note) the edits the desktop made impossible — the desktop wins', async () => {
    const { gateway, session } = setup();
    gateway.desktop([{ op: 'delete_instance', instanceId: I('arr:i1') }]); // v1 is collected
    session.edit([kickOff]); // paints in v1
    session.edit([leadMask]);
    await session.flush();
    expect(gateway.calls).toEqual(['post d0 2', 'post d1 1']);
    expect(session.snapshot().notes).toEqual([
      'Some of your edits no longer apply after the desktop’s changes and were dropped (1).',
    ]);
    expect(session.snapshot().doc).toStrictEqual(gateway.head.doc);
  });

  it('re-reads the head doc when the lineage diverged', async () => {
    const { gateway, session } = setup();
    gateway.desktop([{ op: 'set_instance_label', instanceId: I('arr:i1'), label: 'Intro' }]);
    // Our base isn't in the lineage any more (a restored backup, say).
    (session as unknown as { state: { baseDraftId: string } }).state.baseDraftId = 'gone';
    session.edit([leadMask]);
    await session.flush();
    expect(gateway.calls).toEqual(['post gone 1', 'doc d1', 'post d1 1']);
    expect(session.snapshot().doc.instances[I('arr:i1')].label).toBe('Intro');
  });

  it('re-reads the head doc when the push is too far behind (ops_since null)', async () => {
    const { gateway, session } = setup();
    gateway.tooFar = 1;
    gateway.desktop([{ op: 'set_instance_label', instanceId: I('arr:i1'), label: 'Intro' }]);
    gateway.desktop([{ op: 'set_instance_label', instanceId: I('arr:i2'), label: 'Drop' }]);
    session.edit([kickOff]);
    await session.flush();
    expect(gateway.calls).toEqual(['post d0 1', 'doc d2', 'post d2 1']);
    const snap = session.snapshot();
    expect([snap.status, snap.baseDraftId]).toEqual(['synced', 'd3']);
    expect(snap.doc).toStrictEqual(gateway.head.doc);
  });

  it('a stale_head naming no head keeps every edit and retries later', async () => {
    const { gateway, clock, session } = setup();
    gateway.desktop([{ op: 'set_instance_label', instanceId: I('arr:i1'), label: 'Intro' }]);
    gateway.headlessNext = true;
    session.edit([kickOff]);
    await session.flush();
    expect(session.snapshot()).toMatchObject({ status: 'retrying', baseDraftId: 'd0' });
    expect(session.snapshot().pending).toHaveLength(1);
    await clock.run(); // the retry: a normal stale_head now → rebase → lands
    expect(gateway.calls).toEqual(['post d0 1', 'post d0 1', 'post d1 1']);
    expect(session.snapshot().status).toBe('synced');
    expect(session.snapshot().doc).toStrictEqual(gateway.head.doc);
  });

  it('a push the server applies nothing of — a no-op against the root, parent_draft_id null — settles on the root', async () => {
    const { gateway, session } = setup();
    // The server's root no longer has the chorus: the page's edit in it applies to nothing.
    gateway.drafts[0].doc = applyOps(gateway.drafts[0].doc, [{ op: 'delete_instance', instanceId: I('arr:i2') }]).doc!;
    session.edit([leadMask]);
    await session.flush();
    expect(gateway.drafts).toHaveLength(1); // nothing written
    const snap = session.snapshot();
    expect([snap.status, snap.baseDraftId, snap.pending]).toEqual(['synced', 'd0', []]);
    expect(snap.doc).toStrictEqual(gateway.head.doc);
    expect(snap.notes).toEqual(["1 edit(s) didn't apply on the server (unknown_variant)."]);
  });

  it('stops on update_required and refuses further edits', async () => {
    const { gateway, session } = setup();
    gateway.failNext.push(new SyncHttpError(409, { error: 'update_required' }, 'x'));
    session.edit([kickOff]);
    await session.flush();
    expect(session.snapshot().status).toBe('update_required');
    expect(session.edit([leadMask])).toEqual([{ op: leadMask, reason: 'update_required' }]);
    await session.flush();
    expect(gateway.calls).toEqual(['post d0 1']);
  });

  it('a refused batch (422) is dropped and the view reverts to the server', async () => {
    const { gateway, session } = setup();
    gateway.failNext.push(new SyncHttpError(422, { error: 'stems_missing', track_ids: ['kick'] }, 'x'));
    session.edit([kickOff]);
    await session.flush();
    const snap = session.snapshot();
    expect([snap.status, snap.pending]).toEqual(['synced', []]);
    expect(snap.doc).toStrictEqual(gateway.head.doc);
    expect(snap.notes[0]).toMatch(/refused 1 edit\(s\): stems_missing/);
  });

  it('keeps the queue offline and retries with backoff', async () => {
    const { gateway, clock, session } = setup();
    gateway.failNext.push('network', new SyncHttpError(503, { error: 'contract_engine_unavailable' }, 'x'));
    session.edit([kickOff]);
    await session.flush();
    expect(session.snapshot().status).toBe('offline');
    expect(session.snapshot().pending).toHaveLength(1);
    expect(clock.pending()).toBe(1); // the backoff timer
    await clock.run(); // backoff → retry → 503
    expect(session.snapshot().status).toBe('retrying');
    await clock.run(); // → retry → lands
    expect(session.snapshot().status).toBe('synced');
    expect(gateway.calls).toEqual(['post d0 1', 'post d0 1', 'post d0 1']);
  });

  it('fast-forwards to a new head when nothing is pending; pushes (and rebases) when something is', async () => {
    const { gateway, session } = setup();
    gateway.desktop([{ op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 8 }]);
    await session.remoteHead('d1');
    expect(session.snapshot().doc).toStrictEqual(gateway.head.doc);
    expect(gateway.calls).toEqual(['doc d1']);
    gateway.desktop([{ op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 6 }]);
    session.edit([leadMask]);
    await session.remoteHead('d2');
    expect(gateway.calls).toEqual(['doc d1', 'post d1 1', 'post d2 1']);
    expect(session.snapshot().doc).toStrictEqual(gateway.head.doc);
  });

  it("follows the server's applied list when it drops part of a batch", async () => {
    const { gateway, session } = setup();
    // The server knows a smaller catalog (a track the page believed in isn't pushed).
    session.edit([kickOff, leadMask]);
    gateway.drafts[0].doc = applyOps(gateway.drafts[0].doc, [{ op: 'delete_instance', instanceId: I('arr:i2') }]).doc!;
    await session.flush();
    const snap = session.snapshot();
    expect(snap.notes).toEqual(["1 edit(s) didn't apply on the server (unknown_variant)."]);
    expect(snap.doc).toStrictEqual(gateway.head.doc);
  });
});
