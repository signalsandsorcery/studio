/** The editor's view model: layout, runs, guests, and the px ↔ beat ↔ bar ↔ frame helpers. */
import { describe, expect, it } from 'vitest';

import { lowerLiteral, planGeometry, type SceneCatalog } from '@signalsandsorcery/arranger-contract';

import {
  absoluteBarAt,
  beatToFrame,
  beatToX,
  boundaryBeat,
  buildRowLayout,
  buildTimelineModel,
  cellCenter,
  frameToBeat,
  insertionIndexAt,
  locateBeat,
  rowAt,
  xToBeat,
} from '../editor/model';
import { applyAll, CATALOG, I, readFixture, S, scenarioDoc, seeded, T } from './fixtures';

const sizes = { rowHeight: 22, groupHeight: 20 };

describe('buildTimelineModel', () => {
  it("lays instances out in beats, with handles, meters and each variant's length", () => {
    const model = buildTimelineModel(scenarioDoc('guest-run'), CATALOG);
    expect(model.instances.map((i) => [i.handle, i.label, i.startBar, i.lengthBars, i.startBeat, i.lengthBeats, i.meter])).toEqual([
      ['A1', 'verse', 1, 6, 0, 24, '4/4'],
      ['B1', 'chorus (1)', 7, 6, 24, 24, '4/4'],
      ['B2', 'chorus (2)', 13, 7, 48, 28, '4/4'],
      ['C1', 'bridge', 20, 4, 76, 12, '3/4'],
    ]);
    expect([model.totalBeats, model.totalBars]).toEqual([88, 23]);
    expect(model.groups.map((g) => [g.letter, g.name, g.tracks.length])).toEqual([
      ['A', 'verse', 3],
      ['B', 'chorus', 3],
      ['C', 'bridge', 2],
    ]);
  });

  it("marks guest runs and runs that carry on across a boundary (a's kick across a b b' c)", () => {
    const model = buildTimelineModel(scenarioDoc('guest-run'), CATALOG);
    const kick = model.runs.get(T('t_a_kick'))!;
    expect(kick.map((r) => [r.instanceIndex, r.startBeat, r.endBeat, r.guest, r.continuesIn, r.continuesOut])).toEqual([
      [0, 0, 24, false, false, true],
      [1, 24, 48, true, true, true],
      [2, 48, 76, true, true, true],
      [3, 76, 88, true, true, false],
    ]);
    // a's pad enters b at bar 4 as a guest.
    expect(model.runs.get(T('t_a_pad'))!.filter((r) => r.guest).map((r) => [r.startBeat, r.endBeat])).toEqual([[36, 48]]);
    // Collapsing scene a keeps these guest runs visible as a summary strip.
    expect(model.guestSummary.get(S('sc_a'))!.map((r) => [r.trackId, r.startBeat])).toEqual([
      ['t_a_kick', 24],
      ['t_a_pad', 36],
      ['t_a_kick', 48],
      ['t_a_kick', 76],
    ]);
    expect(model.phaseJumps.map((j) => [j.trackId, j.beat])).toEqual([
      ['t_b_kick', 48],
      ['t_b_lead', 48],
    ]);
  });

  it('carries fades and gains on runs, linked flags, missing scenes and the library', () => {
    const paint = buildTimelineModel(scenarioDoc('paint'), CATALOG);
    const bass = paint.runs.get(T('t_a_bass'))![0];
    expect([bass.startBeat, bass.fadeInBeats]).toEqual([8, 12]);
    expect(paint.runs.get(T('t_b_chords'))![0]).toMatchObject({ gainDb: -3, fadeOutBeats: 4 });

    const linked = applyAll(seeded(), [
      { op: 'duplicate_instance', sourceInstanceId: I('arr:i2'), newInstanceId: I('l'), orderKey: 'a5', linked: true },
      { op: 'save_variant_to_library', variantId: 'arr:v1' as never, name: 'verse · full' },
    ]);
    const model = buildTimelineModel(linked, CATALOG);
    expect(model.instances.map((i) => [i.id, i.linked])).toEqual([
      ['arr:i1', false],
      ['arr:i2', true],
      ['arr:i3', false],
      ['l', true],
    ]);
    expect(model.library.map((v) => v.name)).toEqual(['verse · full']);

    const withoutB = { scenes: CATALOG.scenes.filter((s) => s.id !== 'sc_b'), tracks: CATALOG.tracks.filter((t) => t.homeSceneId !== 'sc_b') };
    const missing = buildTimelineModel(scenarioDoc('missing-scene'), withoutB);
    expect(missing.instances[1]).toMatchObject({ missing: true, handle: '?1', label: 'Missing scene', lengthBeats: 32, meter: '4/4' });
    expect(missing.runs.get(T('t_a_kick'))!.map((r) => r.instanceIndex)).toEqual([0, 2]);
  });
});

describe('px ↔ beat ↔ bar ↔ frame', () => {
  const model = buildTimelineModel(scenarioDoc('guest-run'), CATALOG);

  it('locates the instance and bar under a beat (clamped at both ends)', () => {
    expect(locateBeat(model, 50)).toEqual({ instanceIndex: 2, bar: 1, barStartBeat: 48, barEndBeat: 52 });
    expect(locateBeat(model, 78)).toEqual({ instanceIndex: 3, bar: 1, barStartBeat: 76, barEndBeat: 79 });
    expect(locateBeat(model, 87.9)?.bar).toBe(4);
    expect(locateBeat(model, 88)).toEqual({ instanceIndex: 3, bar: 4, barStartBeat: 85, barEndBeat: 88 });
    expect(locateBeat(model, 88, { clamp: false })).toBeNull();
    expect(locateBeat(model, -3)?.instanceIndex).toBe(0);
    expect(absoluteBarAt(model, 77)).toBe(20);
  });

  it('drops insert at the nearest instance boundary', () => {
    expect([5, 13, 30, 40, 70, 86, 200, -1].map((b) => insertionIndexAt(model, b))).toEqual([0, 1, 1, 2, 3, 4, 4, 0]);
    expect([0, 1, 2, 3, 4].map((i) => boundaryBeat(model, i))).toEqual([0, 24, 48, 76, 88]);
  });

  it('frames follow J15 exactly (absolute rounding from the song start)', () => {
    const tempo = { bpm: 113, sampleRate: 48000 };
    expect([0, 1, 16, 48, 64].map((b) => beatToFrame(b, tempo))).toEqual([0, 25487, 407788, 1223363, 1631150]);
    expect(frameToBeat(407788, tempo)).toBeCloseTo(16, 4);
    // The editor's frames are the contract geometry's frames.
    const geometry = planGeometry(lowerLiteral(scenarioDoc('long-113-many'), readCatalog113()), readCatalog113(), tempo);
    for (const run of geometry.layers[0].runs.slice(0, 5)) expect(run.startFrame).toBe(beatToFrame(run.startBeat, tempo));
    expect(xToBeat(beatToX(12.5, 7), 7)).toBe(12.5);
  });
});

describe('row layout', () => {
  const model = buildTimelineModel(scenarioDoc('guest-run'), CATALOG);

  it('groups tracks under their home scene; collapsing leaves a guest summary strip', () => {
    const open = buildRowLayout(model, new Set(), sizes);
    expect(open.rows.map((r) => [r.kind, r.top, r.kind === 'track' ? r.track.id : r.group.sceneId])).toEqual([
      ['group', 0, 'sc_a'],
      ['track', 20, 't_a_kick'],
      ['track', 42, 't_a_bass'],
      ['track', 64, 't_a_pad'],
      ['group', 86, 'sc_b'],
      ['track', 106, 't_b_kick'],
      ['track', 128, 't_b_lead'],
      ['track', 150, 't_b_chords'],
      ['group', 172, 'sc_c'],
      ['track', 192, 't_c_perc'],
      ['track', 214, 't_c_bell'],
    ]);
    expect(open.height).toBe(236);
    const closed = buildRowLayout(model, new Set([S('sc_b')]), sizes);
    expect(closed.rows.filter((r) => r.group.sceneId === 'sc_b').map((r) => [r.kind, r.top, r.height])).toEqual([
      ['group', 86, 20],
      ['summary', 106, 11],
    ]);
    expect(closed.height).toBe(181);
    expect(closed.byTrack.has(T('t_b_lead'))).toBe(false);
  });

  it('hit-tests rows and finds cell centres', () => {
    const layout = buildRowLayout(model, new Set(), sizes);
    expect(rowAt(layout, 0)?.kind).toBe('group');
    expect(rowAt(layout, 21)).toMatchObject({ kind: 'track', track: { id: 't_a_kick' } });
    expect(rowAt(layout, 235)).toMatchObject({ kind: 'track', track: { id: 't_c_bell' } });
    expect(rowAt(layout, 236)).toBeNull();
    expect(cellCenter(model, layout, 10, T('t_a_kick'), { instanceIndex: 1, bar: 2 })).toEqual({ x: 300, y: 31 });
  });
});

function readCatalog113(): SceneCatalog {
  return readFixture<SceneCatalog>('literal/catalog-113.json');
}
