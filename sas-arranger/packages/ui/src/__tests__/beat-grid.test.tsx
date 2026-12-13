/**
 * Audio regions by the beat in the editor (S-373, D-162 / D-163): the beat
 * grid (the meter's beat, eighths in 6/8), sticky bar lines, and the gestures
 * — a marquee, the caret, paste, split — landing on beats. Real pointer and
 * key sequences; the audio read back through the contract (layerCells).
 */
import { fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import {
  applyOps,
  asArrangementId,
  layerCells,
  seedOps,
  type ArrangementClipboard,
  type ArrangementDoc,
  type Op,
  type RegionSelection,
  type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline } from '../editor/ArrangerTimeline';
import { beatAt, beatAtLine, beatStart, snapToGrid, spanBeats, spanFromBeats, STICKY_BAR_PX } from '../editor/beatGrid';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { applyAll, CATALOG, seeded, T, V } from './fixtures';

const ZOOM = 12;

/** One verse (16 bars of a 4-bar loop: 64 beats) with its kick everywhere. */
const verse = (): ArrangementDoc => applyAll(seeded(['sc_a', 'sc_a']), [{ op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 16 }]);

const CATALOG_68: SceneCatalog = {
  scenes: [...CATALOG.scenes, { id: 'sc_j' as never, name: 'jig', loopBars: 2, meter: '6/8' }],
  tracks: [...CATALOG.tracks, { id: T('t_j_fiddle'), homeSceneId: 'sc_j' as never, panelId: 'synth', role: 'lead', name: 'fiddle1' }],
};

describe('the beat grid', () => {
  const model = buildTimelineModel(verse(), CATALOG);

  it('a beat is the meter’s beat: 4/4 quarter notes; 6/8 eighths', () => {
    expect(beatAt(model, 9.5)).toEqual({ bar: 3, beat: 2, startBeat: 9, endBeat: 10 });
    expect(beatStart(model, { bar: 3, beat: 4 })).toBe(11);
    const jigDoc = applyOps(null, seedOps(CATALOG_68, ['sc_j' as never], { arrangementId: asArrangementId('jig'), projectId: 'p', name: 'jig' }), { catalog: CATALOG_68 }).doc!;
    const jig = buildTimelineModel(jigDoc, CATALOG_68);
    expect(beatAt(jig, 4.2)).toEqual({ bar: 2, beat: 3, startBeat: 4, endBeat: 4.5 });
  });

  it('edges snap to the nearest beat line; a bar line within a few px wins', () => {
    // 2.4 beats into bar 3 (a 12 px/beat zoom): the nearest line is beat 3's start.
    expect(snapToGrid(model, 8 + 2.4, ZOOM)).toBe(10);
    // 0.4 beats before bar 4's line is 4.8 px: within the sticky zone, the bar line wins.
    expect(4.8).toBeLessThanOrEqual(STICKY_BAR_PX);
    expect(snapToGrid(model, 12 - 0.4, ZOOM)).toBe(12);
    // 0.6 beats (7.2 px) before it: the beat line.
    expect(snapToGrid(model, 12 - 0.6, ZOOM)).toBe(11);
  });

  it('spans ↔ beats: whole bars stay whole; anything finer carries beats', () => {
    expect(spanFromBeats(model, T('t_a_kick'), 8, 16)).toEqual({ trackId: 't_a_kick', fromBar: 3, toBar: 4 });
    expect(spanFromBeats(model, T('t_a_kick'), 9, 14)).toEqual({ trackId: 't_a_kick', fromBar: 3, toBar: 4, fromBeat: 2, toBeat: 2 });
    expect(spanBeats(model, { fromBar: 3, toBar: 4, fromBeat: 2, toBeat: 2 })).toEqual([9, 14]);
    expect(beatAtLine(model, 14, 'end')).toEqual({ bar: 4, beat: 2 });
    expect(beatAtLine(model, 14, 'start')).toEqual({ bar: 4, beat: 3 });
  });
});

function setup(initial: ArrangementDoc) {
  const edits: Array<{ ops: Op[]; label: string }> = [];
  const regions: Array<RegionSelection | null> = [];
  const clipboards: Array<ArrangementClipboard | null> = [];
  const current = { doc: initial };
  let n = 0;
  function Host(): JSX.Element {
    const [doc, setDoc] = useState(initial);
    return (
      <ArrangerTimeline
        doc={doc}
        catalog={CATALOG}
        zoom={ZOOM}
        newId={() => `u${++n}`}
        onOps={(ops, label) => {
          const result = applyOps(doc, ops, { catalog: CATALOG });
          expect(result.dropped, JSON.stringify(result.dropped)).toEqual([]);
          edits.push({ ops, label });
          current.doc = result.doc!;
          setDoc(result.doc!);
        }}
        onRegionSelectionChange={(r) => regions.push(r)}
        onClipboardChange={(c) => clipboards.push(c)}
      />
    );
  }
  const utils = render(<Host />);
  const lanes = utils.container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
  const root = utils.container.querySelector('[data-sas-part="arranger"]') as HTMLElement;
  const model = buildTimelineModel(initial, CATALOG);
  const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
  /** A point on a lane at timeline beat `beat` (upper half, like a cell's centre). */
  const at = (trackId: string, beat: number) => {
    const p = cellCenter(model, layout, ZOOM, T(trackId), { instanceIndex: 0, bar: 1 });
    return { x: beat * ZOOM, y: p.y - 4 };
  };
  const click = (p: { x: number; y: number }) => {
    fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y, button: 0 });
    fireEvent.pointerUp(lanes, { clientX: p.x, clientY: p.y, button: 0 });
  };
  const drag = (a: { x: number; y: number }, b: { x: number; y: number }) => {
    fireEvent.pointerDown(lanes, { clientX: a.x, clientY: a.y, button: 0 });
    fireEvent.pointerMove(lanes, { clientX: b.x, clientY: b.y });
    fireEvent.pointerUp(lanes, { clientX: b.x, clientY: b.y, button: 0 });
  };
  const key = (k: string, mods: Record<string, boolean> = {}) => fireEvent.keyDown(root, { key: k, ...mods });
  return { edits, regions, clipboards, current, at, click, drag, key, lastRegion: () => regions[regions.length - 1] };
}

/** The loop beat each beat of a lane plays (null = silent), from the contract. */
const beats = (doc: ArrangementDoc, trackId: string) => layerCells(doc, CATALOG, T(trackId)).map((c) => (c.on ? c.phaseBeats : null));

describe('gestures on the beat grid', () => {
  it('a marquee from beat 2 of bar 3 to the middle of bar 4 selects beats 3.2–4.2', () => {
    const { drag, at, lastRegion } = setup(verse());
    drag(at('t_a_kick', 9.1), at('t_a_kick', 14.2)); // snaps to 9 and 14
    expect(lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 3, toBar: 4, fromBeat: 2, toBeat: 2 }] });
  });

  it('copy beats, click an empty beat (the caret), paste: the beats play there, on the loop beats they were copied from', () => {
    const doc = applyAll(verse(), [{ op: 'set_layer_play', variantId: V('arr:v2'), trackId: T('t_a_kick'), play: 'off' }]);
    const { drag, at, click, key, edits, current, clipboards } = setup(doc);
    drag(at('t_a_kick', 9.1), at('t_a_kick', 14.2));
    key('c', { metaKey: true });
    expect(clipboards.at(-1)).toMatchObject({ kind: 'region', v: 2, label: 'kick1 (5 beats)' });
    // The second verse (bars 17–20) is silent: a click 2 beats into its bar 2 is the caret there.
    click(at('t_a_kick', 64 + 4 + 2.1));
    key('v', { metaKey: true });
    expect(edits.at(-1)!.label).toBe('Paste kick1 (5 beats)');
    const got = beats(current.doc, 't_a_kick');
    expect(got.slice(64, 76)).toEqual([null, null, null, null, null, null, 9, 10, 11, 12, 13, null]);
  });

  it('⌘E on a beat selection inside a clip splits at its edges (clip starts off the downbeat); the middle clip is exactly those beats', () => {
    const { at, click, key, edits, current, lastRegion } = setup(verse());
    const drag = (a: number, b: number) => {
      const p = at('t_a_kick', a);
      const q = at('t_a_kick', b);
      const lanes = document.querySelector('[data-sas-part="lanes"]') as HTMLElement;
      fireEvent.pointerDown(lanes, { clientX: p.x, clientY: p.y, button: 0 });
      fireEvent.pointerMove(lanes, { clientX: q.x, clientY: q.y });
      fireEvent.pointerUp(lanes, { clientX: q.x, clientY: q.y, button: 0 });
    };
    drag(10.05, 13.05); // beats 10 → 13: 3.3–4.1
    expect(lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 3, toBar: 4, fromBeat: 3, toBeat: 1 }] });
    key('e', { metaKey: true });
    expect(edits.at(-1)!.label).toBe('Split kick1 at 3.3, 4.2');
    expect(current.doc.variants[V('arr:v1')].layers[T('t_a_kick')]?.subBar?.splits).toEqual([
      { bar: 3, atBeats: 2 },
      { bar: 4, atBeats: 1 },
    ]);
    // The middle clip, clicked: exactly those beats.
    click(at('t_a_kick', 11.5));
    expect(lastRegion()).toEqual({ spans: [{ trackId: 't_a_kick', fromBar: 3, toBar: 4, fromBeat: 3, toBeat: 1 }] });
  });
});

describe('the model draws what plays, by the beat', () => {
  it('a run ending on beat 2 ends there; its piece reads from its own loop beat; a sub-bar split is a clip start', () => {
    const doc = applyAll(verse(), [
      { op: 'set_layer_play', variantId: V('arr:v1'), trackId: T('t_a_kick'), play: { mask: '0111000000000000' } },
      { op: 'set_layer_sub_bar', variantId: V('arr:v1'), trackId: T('t_a_kick'), subBar: { play: { '2': '0011', '4': '1100' }, splits: [{ bar: 3, atBeats: 1 }] } },
    ]);
    const model = buildTimelineModel(doc, CATALOG);
    const run = model.runs.get(T('t_a_kick'))!.find((r) => r.instanceIndex === 0)!;
    expect([run.enterBar, run.endBar, run.startBeat, run.endBeat]).toEqual([2, 4, 6, 14]);
    expect(run.pieces).toEqual([{ startBeat: 6, endBeat: 14, sourceOffsetBeats: 6 }]);
    expect(model.clipStarts.get(T('t_a_kick'))).toEqual([9]);
  });
});
