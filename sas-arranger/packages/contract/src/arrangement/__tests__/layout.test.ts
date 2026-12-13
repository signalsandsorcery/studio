/**
 * The Arrange view's row order (S-284 / S-285, contract 0.10.0, Steve's
 * D-110; answers D-114): the scene groups' order (tracks move with their
 * group) and each group's track order, saved in the arrangement as VIEW
 * state — lowering never reads it, the handles keep their catalog letters;
 * a track never leaves its home scene's group; ids added later follow, ids
 * gone are skipped; two undoable ops with exact inverses, per-list field keys.
 */
import { describe, expect, it } from 'vitest';

import { applyOps } from '../apply';
import { canonicalJson } from '../canonical';
import { fieldKeysOverlap, opFieldKeys } from '../fieldKeys';
import { moveSceneOps, moveTrackOps, orderedScenes, orderedTracks } from '../layout';
import { lowerLiteral } from '../lower';
import { replaceDocOps } from '../replace';
import { seedDoc } from '../seed';
import { validateDoc } from '../apply';
import { asArrangementId, type ArrangementDoc, type Op, type SceneId, type TrackId } from '../types';
import { CATALOG, SCENARIOS } from './scenarios';

const S = (s: string) => s as SceneId;
const T = (s: string) => s as TrackId;
const ctx = { catalog: CATALOG };
const seeded = (): ArrangementDoc => seedDoc(CATALOG, null, { arrangementId: asArrangementId('arr'), projectId: 'p' });
const apply = (doc: ArrangementDoc | null, ops: Op[]) => applyOps(doc, ops, ctx);
/** Apply; nothing dropped; the inverse gives back exactly the doc before. */
const exact = (doc: ArrangementDoc, ops: Op[]): ArrangementDoc => {
  const r = apply(doc, ops);
  expect(r.dropped).toEqual([]);
  expect(canonicalJson(apply(r.doc, r.inverse).doc)).toBe(canonicalJson(doc));
  return r.doc!;
};
const sceneIds = (doc: ArrangementDoc) => orderedScenes(doc, CATALOG).map((s) => s.id);
const trackIds = (doc: ArrangementDoc, sceneId: string) => orderedTracks(doc, CATALOG, S(sceneId)).map((t) => t.id);

describe('set_scene_order / set_track_order', () => {
  it('store the order; the inverse restores the one before; null or [] goes back to the catalog order', () => {
    const doc = exact(seeded(), [{ op: 'set_scene_order', order: [S('sc_c'), S('sc_a'), S('sc_b')] }]);
    expect(doc.layout).toEqual({ sceneOrder: ['sc_c', 'sc_a', 'sc_b'] });
    expect(sceneIds(doc)).toEqual(['sc_c', 'sc_a', 'sc_b']);
    const tracks = exact(doc, [{ op: 'set_track_order', sceneId: S('sc_a'), order: [T('t_a_pad'), T('t_a_kick'), T('t_a_bass')] }]);
    expect(trackIds(tracks, 'sc_a')).toEqual(['t_a_pad', 't_a_kick', 't_a_bass']);
    const r = apply(tracks, [{ op: 'set_scene_order', order: [] }]);
    expect(r.applied).toEqual([{ op: 'set_scene_order', order: null }]);
    expect(r.inverse).toEqual([{ op: 'set_scene_order', order: ['sc_c', 'sc_a', 'sc_b'] }]);
    const cleared = exact(r.doc!, [{ op: 'set_track_order', sceneId: S('sc_a'), order: null }]);
    expect(cleared.layout).toBeUndefined(); // nothing left: the key goes
    expect(canonicalJson(cleared)).toBe(canonicalJson(seeded()));
  });

  it('the same order again changes nothing (no inverse)', () => {
    const doc = exact(seeded(), [{ op: 'set_scene_order', order: [S('sc_b'), S('sc_a')] }]);
    expect(apply(doc, [{ op: 'set_scene_order', order: [S('sc_b'), S('sc_a')] }]).inverse).toEqual([]);
    expect(apply(seeded(), [{ op: 'set_track_order', sceneId: S('sc_a'), order: null }]).inverse).toEqual([]);
  });

  it('malformed lists are dropped as invalid; an unknown scene group too; ids not (yet) in the catalog are kept', () => {
    const reasons = (op: unknown) => apply(seeded(), [op as Op]).dropped.map((d) => d.reason);
    expect(reasons({ op: 'set_scene_order', order: [S('sc_a'), S('sc_a')] })).toEqual(['invalid']);
    expect(reasons({ op: 'set_scene_order', order: 'sc_a' })).toEqual(['invalid']);
    expect(reasons({ op: 'set_scene_order', order: [S('sc_a'), 7] })).toEqual(['invalid']);
    expect(reasons({ op: 'set_scene_order', order: Array.from({ length: 1025 }, (_, i) => `s${i}`) })).toEqual(['invalid']);
    expect(reasons({ op: 'set_track_order', sceneId: '', order: [T('t_a_kick')] })).toEqual(['invalid']);
    expect(reasons({ op: 'set_track_order', sceneId: S('sc_gone'), order: [T('t_a_kick')] })).toEqual(['unknown_scene']);
    expect(reasons({ op: 'set_track_order', sceneId: S('sc_gone'), order: null })).toEqual([]);
    // A peer with a newer catalog names a scene this one hasn't seen: kept (readers skip it until it exists).
    const ahead = exact(seeded(), [{ op: 'set_scene_order', order: [S('sc_new'), S('sc_b')] }]);
    expect(ahead.layout?.sceneOrder).toEqual(['sc_new', 'sc_b']);
    expect(sceneIds(ahead)).toEqual(['sc_b', 'sc_a', 'sc_c']);
  });

  it('collide only on the same list (D-081, per field)', () => {
    const scenes = opFieldKeys({ op: 'set_scene_order', order: null });
    const groupA = opFieldKeys({ op: 'set_track_order', sceneId: S('sc_a'), order: null });
    const groupB = opFieldKeys({ op: 'set_track_order', sceneId: S('sc_b'), order: null });
    expect([scenes, groupA]).toEqual([['layout:scenes'], ['layout:tracks:sc_a']]);
    expect(fieldKeysOverlap(scenes, groupA)).toBe(false);
    expect(fieldKeysOverlap(groupA, groupB)).toBe(false);
    expect(fieldKeysOverlap(groupA, opFieldKeys({ op: 'set_track_order', sceneId: S('sc_a'), order: [T('t_a_kick')] }))).toBe(true);
    expect(fieldKeysOverlap(scenes, opFieldKeys({ op: 'delete_arrangement', arrangementId: asArrangementId('arr') }))).toBe(true);
  });
});

describe('the readers', () => {
  it('listed ids first, in order; ids added since follow in catalog order; ids gone are skipped', () => {
    const doc = exact(seeded(), [
      { op: 'set_scene_order', order: [S('sc_gone'), S('sc_c')] },
      { op: 'set_track_order', sceneId: S('sc_b'), order: [T('t_b_chords'), T('t_gone')] },
    ]);
    expect(sceneIds(doc)).toEqual(['sc_c', 'sc_a', 'sc_b']);
    expect(trackIds(doc, 'sc_b')).toEqual(['t_b_chords', 't_b_kick', 't_b_lead']);
  });

  it('a track never leaves its home group: one listed under another scene is ignored there', () => {
    const doc = exact(seeded(), [{ op: 'set_track_order', sceneId: S('sc_a'), order: [T('t_b_lead'), T('t_a_pad')] }]);
    expect(trackIds(doc, 'sc_a')).toEqual(['t_a_pad', 't_a_kick', 't_a_bass']);
    expect(trackIds(doc, 'sc_b')).toEqual(['t_b_kick', 't_b_lead', 't_b_chords']);
  });

  it('no doc / no layout: the catalog order', () => {
    expect(orderedScenes(null, CATALOG).map((s) => s.id)).toEqual(['sc_a', 'sc_b', 'sc_c']);
    expect(orderedTracks(undefined, CATALOG, S('sc_c')).map((t) => t.id)).toEqual(['t_c_perc', 't_c_bell']);
  });
});

describe('moves', () => {
  it('a scene group moves to an index; the whole list is written; back to the catalog order → null', () => {
    const doc = seeded();
    expect(moveSceneOps(doc, CATALOG, S('sc_c'), 0)).toEqual([{ op: 'set_scene_order', order: ['sc_c', 'sc_a', 'sc_b'] }]);
    const moved = exact(doc, moveSceneOps(doc, CATALOG, S('sc_c'), 0));
    expect(moveSceneOps(moved, CATALOG, S('sc_a'), 99)).toEqual([{ op: 'set_scene_order', order: ['sc_c', 'sc_b', 'sc_a'] }]);
    expect(moveSceneOps(moved, CATALOG, S('sc_c'), 2)).toEqual([{ op: 'set_scene_order', order: null }]);
    expect(moveSceneOps(moved, CATALOG, S('sc_c'), 0)).toEqual([]);
    expect(moveSceneOps(moved, CATALOG, S('sc_gone'), 0)).toEqual([]);
  });

  it('a track moves within its group; stale ids are tidied away by the move', () => {
    const doc = exact(seeded(), [{ op: 'set_track_order', sceneId: S('sc_b'), order: [T('t_gone'), T('t_b_lead')] }]);
    expect(moveTrackOps(doc, CATALOG, T('t_b_chords'), 0)).toEqual([{ op: 'set_track_order', sceneId: 'sc_b', order: ['t_b_chords', 't_b_lead', 't_b_kick'] }]);
    expect(moveTrackOps(seeded(), CATALOG, T('t_a_kick'), 1)).toEqual([{ op: 'set_track_order', sceneId: 'sc_a', order: ['t_a_bass', 't_a_kick', 't_a_pad'] }]);
    expect(moveTrackOps(doc, CATALOG, T('t_b_lead'), 1)).toEqual([{ op: 'set_track_order', sceneId: 'sc_b', order: null }]);
    expect(moveTrackOps(doc, CATALOG, T('t_unknown'), 0)).toEqual([]);
  });
});

describe('view state only', () => {
  it('lowering every literal scenario is bit-identical with any order (handles keep their letters)', () => {
    let checked = 0;
    for (const make of SCENARIOS) {
      const { doc, catalog } = make();
      const reversed = applyOps(
        doc,
        [
          { op: 'set_scene_order', order: [...catalog.scenes].reverse().map((s) => s.id) },
          ...catalog.scenes.map((s): Op => ({
            op: 'set_track_order',
            sceneId: s.id,
            order: catalog.tracks.filter((t) => t.homeSceneId === s.id).reverse().map((t) => t.id),
          })),
        ],
        { catalog }
      );
      expect(reversed.dropped).toEqual([]);
      expect(canonicalJson(lowerLiteral(reversed.doc!, catalog))).toBe(canonicalJson(lowerLiteral(doc, catalog)));
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });

  it('validateDoc reads it; a malformed one is named', () => {
    const doc = exact(seeded(), [{ op: 'set_scene_order', order: [S('sc_b')] }]);
    expect(validateDoc(doc)).toEqual([]);
    expect(validateDoc({ ...doc, layout: { sceneOrder: ['sc_a', 'sc_a'] } })).toEqual(['layout: sceneOrder names an id twice']);
    expect(validateDoc({ ...doc, layout: { trackOrder: { sc_a: 'x' } } })).toEqual(['layout: trackOrder sc_a must be a list of ids']);
  });

  it('a newer peer’s layout keys are carried', () => {
    const doc = exact(seeded(), [{ op: 'set_scene_order', order: [S('sc_b')] }]);
    const later = { ...doc, layout: { ...doc.layout, collapsed: ['sc_a'] } } as ArrangementDoc;
    const r = apply(later, [{ op: 'set_track_order', sceneId: S('sc_a'), order: [T('t_a_pad')] }]);
    expect(r.doc!.layout).toEqual({ sceneOrder: ['sc_b'], trackOrder: { sc_a: ['t_a_pad'] }, collapsed: ['sc_a'] });
  });

  it('delete_arrangement → undo brings the order back', () => {
    const doc = exact(seeded(), [
      { op: 'set_scene_order', order: [S('sc_c')] },
      { op: 'set_track_order', sceneId: S('sc_a'), order: [T('t_a_pad')] },
    ]);
    const gone = apply(doc, [{ op: 'delete_arrangement', arrangementId: doc.id }]);
    expect(gone.doc).toBeNull();
    expect(canonicalJson(apply(null, gone.inverse).doc)).toBe(canonicalJson(doc));
  });

  it('a version restore brings the order back with layout: true; a proposal keeps the user’s order', () => {
    const older = exact(seeded(), [{ op: 'set_scene_order', order: [S('sc_c'), S('sc_b')] }]);
    const now = exact(seeded(), [
      { op: 'set_scene_order', order: [S('sc_b')] },
      { op: 'set_track_order', sceneId: S('sc_a'), order: [T('t_a_pad')] },
    ]);
    const restore = replaceDocOps(now, older, { layout: true });
    expect(restore).toEqual([
      { op: 'set_scene_order', order: ['sc_c', 'sc_b'] },
      { op: 'set_track_order', sceneId: 'sc_a', order: null },
    ]);
    expect(canonicalJson(exact(now, restore).layout)).toBe(canonicalJson(older.layout));
    expect(replaceDocOps(now, older)).toEqual([]);
  });
});
