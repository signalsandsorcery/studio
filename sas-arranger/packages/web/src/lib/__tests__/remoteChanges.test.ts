/**
 * Who changed what (S-199): the device a web call names (four words only),
 * the toast's words for the other device, the sections and rows to outline,
 * the toast's Undo (the batch's inverse minus the fields written since), and
 * ops in words for "what didn't apply".
 */
import { describe, expect, it } from 'vitest';
import {
  applyOps,
  asArrangementId,
  seedDoc,
  type InstanceId,
  type Op,
  type SceneCatalog,
  type SceneId,
  type TrackId,
  type VariantId,
} from '@signalsandsorcery/arranger-contract';

import { attributionHeaders, webDevice, whoChanged } from '../attribution';
import { changedTargets, describeOp, remoteChangeText, RemoteUndo } from '../remoteChanges';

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
const SEED = seedDoc(CATALOG, ['a', 'b', 'a'] as SceneId[], { arrangementId: asArrangementId('arr'), projectId: 'p' });

describe('attribution', () => {
  it('names the device in four words at most: iPhone, iPad (also as a "Mac" with touch), Android, Browser', () => {
    expect(webDevice({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' })).toBe('iPhone');
    expect(webDevice({ userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)' })).toBe('iPad');
    expect(webDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 })).toBe('iPad');
    expect(webDevice({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' })).toBe('Android');
    expect(webDevice({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 })).toBe('Browser');
    expect(webDevice(undefined)).toBe('Browser');
    expect(attributionHeaders({ userAgent: 'Android' })).toEqual({ 'X-SAS-Client': 'web', 'X-SAS-Device': 'Android' });
  });

  it('the toast says who: your Mac, the desktop, another device', () => {
    expect(remoteChangeText(3, { client_kind: 'desktop', device_label: 'Mac' })).toBe('3 changes from your Mac');
    expect(remoteChangeText(1, { client_kind: 'web', device_label: 'iPhone' })).toBe('1 change from your iPhone');
    expect(whoChanged({ client_kind: 'desktop', device_label: null })).toBe('the desktop');
    expect(whoChanged(null)).toBe('another device');
  });
});

describe('changedTargets', () => {
  it('the sections an op names, every section playing a changed scene content, and the rows', () => {
    const [i1, , i3] = Object.values(SEED.instances).sort((a, b) => (a.orderKey < b.orderKey ? -1 : 1));
    // i1 and i3 are both verses; a linked copy shares content — make i3 play i1's variant.
    const doc = applyOps(SEED, [{ op: 'set_instance_variant', instanceId: i3.id, variantId: i1.variantId }], { catalog: CATALOG }).doc!;
    const ops: Op[] = [
      { op: 'set_layer_fade', variantId: i1.variantId, trackId: T('kick'), fadeInBeats: 2 },
      { op: 'set_track_mute', trackId: T('lead'), muted: true },
    ];
    expect(changedTargets(ops, doc)).toEqual({ instanceIds: [i1.id, i3.id], trackIds: ['kick', 'lead'] });
    // A deleted section isn't there to outline.
    expect(changedTargets([{ op: 'delete_instance', instanceId: I('gone') }], doc).instanceIds).toEqual([]);
  });
});

describe('RemoteUndo', () => {
  it('sends the inverse, minus the fields written since (here or by the other device again)', () => {
    const undo = new RemoteUndo();
    const inverse: Op[] = [
      { op: 'set_track_mute', trackId: T('kick'), muted: false },
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('lead'), play: null },
    ];
    undo.arm(inverse);
    expect(undo.armed).toBe(true);
    undo.touched([{ op: 'set_track_mute', trackId: T('kick'), muted: true }]);
    expect(undo.take()).toEqual({ ops: [inverse[1]], skipped: 1 });
    expect(undo.armed).toBe(false);
    undo.arm(inverse);
    undo.touched(null); // unknown: everything counts as written
    expect(undo.take()).toEqual({ ops: [], skipped: 2 });
  });
});

describe('describeOp', () => {
  it('in a few words, with track and section names', () => {
    const doc = applyOps(SEED, [{ op: 'set_instance_label', instanceId: I('arr:i2'), label: 'Big chorus' }], { catalog: CATALOG }).doc!;
    expect(describeOp({ op: 'set_track_mute', trackId: T('kick'), muted: true }, doc, CATALOG)).toBe('mute kick1');
    expect(describeOp({ op: 'set_layer_fade', variantId: V('arr:v1'), trackId: T('kick'), fadeInBeats: 1 }, doc, CATALOG)).toBe('a fade on kick1 in Verse (1)');
    expect(describeOp({ op: 'delete_instance', instanceId: I('arr:i2') }, doc, CATALOG)).toBe('deleting Big chorus');
    expect(describeOp({ op: 'delete_instance', instanceId: I('gone') }, doc, CATALOG)).toBe('deleting a section');
    expect(describeOp({ op: 'rename_arrangement', arrangementId: asArrangementId('arr'), name: 'x' }, doc, CATALOG)).toBe('rename arrangement');
  });
});

describe('scene levels (S-270)', () => {
  it('a scene level from the desktop outlines every section of that scene, and reads as words', () => {
    const op: Op = { op: 'set_scene_gain', sceneId: 'a' as never, gain: { gainDb: 4, source: 'kick-match' } };
    const ids = Object.values(SEED.instances).filter((i) => SEED.variants[i.variantId].sceneId === 'a').map((i) => i.id).sort();
    expect([...changedTargets([op], SEED).instanceIds].sort()).toEqual(ids);
    expect(describeOp(op, SEED, CATALOG)).toBe('the level of Verse');
  });
});

describe('the row order (S-284 / S-285)', () => {
  it('a reorder from another device outlines the rows that moved, and reads as words', () => {
    const tracks: Op = { op: 'set_track_order', sceneId: 'a' as SceneId, order: [T('kick')] };
    const scenes: Op = { op: 'set_scene_order', order: ['b' as SceneId, 'a' as SceneId] };
    expect(changedTargets([tracks], SEED)).toEqual({ instanceIds: [], trackIds: ['kick'] });
    expect(changedTargets([scenes], SEED)).toEqual({ instanceIds: [], trackIds: [] });
    expect(describeOp(tracks, SEED, CATALOG)).toBe("the order of Verse's tracks");
    expect(describeOp(scenes, SEED, CATALOG)).toBe('the order of the scene groups');
  });
});

describe('take picks (S-319)', () => {
  it("another device's take pick outlines its section and reads as words", () => {
    const id = Object.keys(SEED.instances).sort()[0] as InstanceId;
    const op: Op = { op: 'set_instance_alt_pick', instanceId: id, groupId: 'g_vox', order: 1 };
    expect(changedTargets([op], SEED).instanceIds).toEqual([id]);
    expect(describeOp(op, SEED, CATALOG)).toMatch(/^the take of /);
  });
});
