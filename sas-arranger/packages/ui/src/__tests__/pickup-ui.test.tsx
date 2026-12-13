/**
 * Pickup bars in the editor (S-385; Steve: "I can imagine a fixed add bar
 * button on the left, please implement" — and the pickup is the song's,
 * filled by whichever section comes first, so an empty arrangement takes it
 * too and a scene dropped in starts on bar 1): the corner's "+ Bar" / "−",
 * the pickup band on the ruler, strip and lanes, and the lanes' gestures
 * leaving it alone.
 */
import { fireEvent, render } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import { applyOps, asArrangementId, emptyDoc, MAX_PICKUP_BARS, type ArrangementDoc, type Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerCapability } from '../editor/ArrangerTimeline';
import { pickupBarsOps } from '../editor/gestures';
import { boundaryBeat, buildRowLayout, buildTimelineModel, insertionIndexAt, locateBeat } from '../editor/model';
import { applyAll, CATALOG, seeded, T } from './fixtures';

const ZOOM = 12;

function setup(initial: ArrangementDoc, opts: { capabilities?: Partial<Record<ArrangerCapability, boolean>>; readOnly?: boolean; tool?: 'draw' | 'select' } = {}) {
  const edits: Array<{ ops: Op[]; label: string }> = [];
  const current = { doc: initial };
  let n = 0;
  function Host(): JSX.Element {
    const [doc, setDoc] = useState(initial);
    return (
      <ArrangerTimeline
        doc={doc}
        catalog={CATALOG}
        zoom={ZOOM}
        newId={() => `n${++n}`}
        readOnly={opts.readOnly}
        capabilities={opts.capabilities}
        defaultTool={opts.tool}
        onOps={(ops, label) => {
          const result = applyOps(doc, ops, { catalog: CATALOG });
          expect(result.dropped).toEqual([]);
          edits.push({ ops, label });
          current.doc = result.doc!;
          setDoc(result.doc!);
        }}
      />
    );
  }
  const utils = render(<Host />);
  const part = (name: string) => utils.container.querySelector(`[data-sas-part="${name}"]`) as HTMLElement | null;
  return { ...utils, edits, current, part };
}

const chorusFirst = (): ArrangementDoc => seeded(['sc_b', 'sc_a']);

describe('the pinned "+ Bar" button (S-385)', () => {
  it('click 1, click 2 on an 8-bar chorus: the pickup grows, the chorus’s downbeat stays bar 1; "−" takes one off; undo-able ops', () => {
    const { part, edits, current } = setup(chorusFirst());
    expect(part('pickup')).toBeNull();
    expect(part('pickup-remove')).toBeNull();
    fireEvent.click(part('pickup-add')!);
    expect(edits.at(-1)).toEqual({ ops: [{ op: 'set_pickup_bars', pickupBars: 1 }], label: 'Add a pickup bar' });
    fireEvent.click(part('pickup-add')!);
    expect(edits.at(-1)).toEqual({ ops: [{ op: 'set_pickup_bars', pickupBars: 2 }], label: 'Add a pickup bar (2)' });
    const model = buildTimelineModel(current.doc, CATALOG);
    expect(model.pickup).toMatchObject({ bars: 2, beats: 8, instanceId: 'arr:i1' });
    expect(model.instances.map((i) => [i.startBar, i.startBeat])).toEqual([
      [1, 8],
      [9, 40],
    ]);
    // The strip names it and what fills it; the pickup sits left of the first section.
    expect(part('pickup')!.textContent).toBe('Pickup → B1');
    expect(part('pickup')!.style.width).toBe(`${8 * ZOOM}px`);
    fireEvent.click(part('pickup-remove')!);
    expect(edits.at(-1)).toEqual({ ops: [{ op: 'set_pickup_bars', pickupBars: 1 }], label: 'Remove a pickup bar' });
    fireEvent.click(part('pickup-remove')!);
    expect(edits.at(-1)!.ops).toEqual([{ op: 'set_pickup_bars', pickupBars: null }]);
    expect(current.doc.pickupBars).toBeUndefined();
    expect(part('pickup-remove')).toBeNull();
  });

  it('works on an EMPTY arrangement: an empty 4/4 slot waits; the first scene added fills it, its downbeat on bar 1', () => {
    const empty = emptyDoc({ arrangementId: asArrangementId('arr'), projectId: 'p', name: 'e' });
    const { part, current, container } = setup(empty);
    fireEvent.click(part('pickup-add')!);
    fireEvent.click(part('pickup-add')!);
    expect(current.doc.pickupBars).toBe(2);
    expect(part('pickup')!.dataset.empty).toBe('');
    expect(part('pickup')!.textContent).toBe('Pickup');
    const model = buildTimelineModel(current.doc, CATALOG);
    expect([model.pickup?.beats, model.totalBeats, boundaryBeat(model, 0)]).toEqual([8, 8, 8]);
    // Add the verse (the palette, from the keyboard): it is the first section, and it fills the pickup.
    fireEvent.keyDown(container.querySelector('[data-sas-part="palette-scene"][data-scene-id="sc_a"]') as HTMLElement, { key: 'Enter' });
    const filled = buildTimelineModel(current.doc, CATALOG);
    expect(filled.instances.map((i) => [i.startBar, i.startBeat])).toEqual([[1, 8]]);
    expect(filled.pickup).toMatchObject({ bars: 2, instanceId: filled.instances[0].id });
    expect(part('pickup')!.dataset.empty).toBeUndefined();
  });

  it('stops at MAX_PICKUP_BARS; hidden when the host switches pickup off, or read-only', () => {
    const full = applyAll(chorusFirst(), [{ op: 'set_pickup_bars', pickupBars: MAX_PICKUP_BARS }]);
    expect(pickupBarsOps(full, 1)).toEqual([]);
    expect((setup(full).part('pickup-add') as HTMLButtonElement).disabled).toBe(true);
    expect(setup(chorusFirst(), { capabilities: { pickup: false } }).part('pickup-add')).toBeNull();
    expect(setup(chorusFirst(), { readOnly: true }).part('pickup-add')).toBeNull();
  });
});

describe('the pickup in the model and the lanes (S-385)', () => {
  const doc = applyAll(chorusFirst(), [
    { op: 'set_layer_fade', variantId: 'arr:v1' as never, trackId: T('t_b_kick'), fadeInBeats: 2 },
    { op: 'set_layer_play', variantId: 'arr:v1' as never, trackId: T('t_b_lead'), play: { mask: '01111111' } },
    { op: 'set_pickup_bars', pickupBars: 2 },
  ]);
  const model = buildTimelineModel(doc, CATALOG);

  it('what the pickup plays: each layer at the downbeat, a pickup earlier in its loop, its fade-in at the song start', () => {
    expect([...model.pickup!.runs.keys()]).toEqual([T('t_b_kick'), T('t_b_chords')]);
    expect(model.pickup!.runs.get(T('t_b_kick'))).toMatchObject({ startBeat: 0, endBeat: 8, fadeInBeats: 2, pieces: [{ startBeat: 0, endBeat: 8, sourceOffsetBeats: 24 }] });
  });

  it('the first section’s carried runs continue in from the pickup: no fade drawn at bar 1, as the lowering plays it', () => {
    const kick = model.runs.get(T('t_b_kick'))![0];
    expect([kick.startBeat, kick.continuesIn, kick.fadeInBeats]).toEqual([8, true, 0]);
    expect(model.clips.get(T('t_b_kick'))![0].fadeInBeats).toBe(0);
    expect(model.runs.get(T('t_b_lead'))![0]).toMatchObject({ startBeat: 12, continuesIn: false });
  });

  it('beats in the pickup are no section’s: no cell under them, a drop there goes first', () => {
    expect(locateBeat(model, 3, { clamp: false })).toBeNull();
    expect(locateBeat(model, 3)).toMatchObject({ instanceIndex: 0, bar: 1, barStartBeat: 8 });
    expect(locateBeat(model, 8, { clamp: false })).toMatchObject({ instanceIndex: 0, bar: 1 });
    expect(insertionIndexAt(model, 2)).toBe(0);
    expect(boundaryBeat(model, 0)).toBe(8);
  });

  it('a Draw click in the pickup paints nothing; one at bar 1 still toggles the section', () => {
    const { container, edits } = setup(doc, { tool: 'draw' });
    const lanes = container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
    const row = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 }).byTrack.get(T('t_b_kick'))!;
    const y = row.top + 11;
    fireEvent.pointerDown(lanes, { clientX: 4 * ZOOM, clientY: y, button: 0 });
    fireEvent.pointerUp(lanes, { clientX: 4 * ZOOM, clientY: y, button: 0 });
    expect(edits).toEqual([]);
    fireEvent.pointerDown(lanes, { clientX: 10 * ZOOM, clientY: y, button: 0 });
    fireEvent.pointerUp(lanes, { clientX: 10 * ZOOM, clientY: y, button: 0 });
    expect(edits.at(-1)!.ops).toEqual([{ op: 'set_layer_play', variantId: 'arr:v1', trackId: 't_b_kick', play: 'off' }]);
  });

  it('no pickup: the model is as before (bit-identical positions)', () => {
    const plain = buildTimelineModel(chorusFirst(), CATALOG);
    expect(plain.pickup).toBeNull();
    expect(plain.instances.map((i) => i.startBeat)).toEqual([0, 32]);
  });
});
