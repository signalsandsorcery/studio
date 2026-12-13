/**
 * Mute / solo per row (S-166, D-071): "M" and "S" beside each track id, ONE
 * op per click, lit when on; rows that aren't heard are dimmed — silenced by
 * the arrangement's mute / solo, or by the host (the composer's mute,
 * `externallyMuted`, whose M stays unlit). A host that applies every batch.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';

import { applyOps, type ArrangementDoc, type Op } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline, type ArrangerTimelineProps } from '../editor/ArrangerTimeline';
import { drawLanes } from '../editor/draw';
import { buildRowLayout, buildTimelineModel } from '../editor/model';
import { DEFAULT_THEME } from '../theme';
import { CATALOG, seeded, T } from './fixtures';

function setup(initial: ArrangementDoc, extra: Partial<ArrangerTimelineProps> = {}) {
  const edits: Array<{ ops: Op[]; label: string }> = [];
  const current = { doc: initial };
  function Host(): JSX.Element {
    const [doc, setDoc] = useState(initial);
    return (
      <ArrangerTimeline
        doc={doc}
        catalog={CATALOG}
        zoom={10}
        onOps={(ops, label) => {
          const result = applyOps(doc, ops, { catalog: CATALOG });
          expect(result.dropped, JSON.stringify(result.dropped)).toEqual([]);
          edits.push({ ops, label });
          current.doc = result.doc!;
          setDoc(result.doc!);
        }}
        {...extra}
      />
    );
  }
  const utils = render(<Host />);
  const row = (trackId: string) => utils.container.querySelector(`[data-sas-part="track"][data-track-id="${trackId}"]`) as HTMLElement;
  const m = (trackId: string) => row(trackId).querySelector('[data-sas-part="mute"]') as HTMLButtonElement;
  const s = (trackId: string) => row(trackId).querySelector('[data-sas-part="solo"]') as HTMLButtonElement;
  const heard = () => CATALOG.tracks.filter((t) => row(t.id).dataset.audible !== 'false').map((t) => t.id);
  return { ...utils, edits, current, row, m, s, heard };
}

describe('M and S beside the track id', () => {
  it('every row has them, off; M → one op, lit, the row dimmed; again → back', () => {
    const { row, m, edits, heard } = setup(seeded());
    expect(row('t_a_kick').textContent).toBe('kick1MS');
    expect([m('t_a_kick').getAttribute('aria-pressed'), screen.getByRole('button', { name: 'Solo kick1' }).getAttribute('aria-pressed')]).toEqual(['false', 'false']);
    fireEvent.click(m('t_a_kick'));
    expect(edits.at(-1)).toEqual({ ops: [{ op: 'set_track_mute', trackId: 't_a_kick', muted: true }], label: 'Mute kick1' });
    expect(m('t_a_kick').getAttribute('aria-pressed')).toBe('true');
    expect(heard()).not.toContain('t_a_kick');
    expect((row('t_a_kick').children[1] as HTMLElement).style.opacity).toBe('0.45');
    fireEvent.click(m('t_a_kick'));
    expect(edits.at(-1)!.label).toBe('Unmute kick1');
    expect(heard()).toEqual(CATALOG.tracks.map((t) => t.id));
  });

  it('S: only soloed rows are heard; Alt-click solos one alone (one batch); mute wins over solo', () => {
    const { s, m, edits, heard } = setup(seeded());
    fireEvent.click(s('t_b_lead'));
    expect(edits.at(-1)!.label).toBe('Solo lead1');
    expect(heard()).toEqual(['t_b_lead']);
    fireEvent.click(s('t_a_bass'));
    expect(heard()).toEqual(['t_a_bass', 't_b_lead']);
    fireEvent.click(s('t_a_kick'), { altKey: true });
    expect(edits.at(-1)).toEqual({
      ops: [
        { op: 'set_track_solo', trackId: 't_a_bass', soloed: false },
        { op: 'set_track_solo', trackId: 't_b_lead', soloed: false },
        { op: 'set_track_solo', trackId: 't_a_kick', soloed: true },
      ],
      label: 'Solo kick1 alone',
    });
    expect(heard()).toEqual(['t_a_kick']);
    fireEvent.click(m('t_a_kick'));
    expect(heard()).toEqual([]); // the only soloed row is muted: nothing is heard
  });

  it("a row the host silences (the composer's mute) is dimmed with its reason; its M stays unlit", () => {
    const { row, m, heard } = setup(seeded(), { externallyMuted: { [T('t_a_pad')]: 'muted in Compose' } });
    expect(heard()).not.toContain('t_a_pad');
    expect(row('t_a_pad').querySelector('[data-sas-part="external-mute"]')!.textContent).toBe('muted in Compose');
    expect(m('t_a_pad').getAttribute('aria-pressed')).toBe('false');
  });

  it('read-only: the states show, the buttons are disabled', () => {
    const doc = applyOps(seeded(), [{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: true }], { catalog: CATALOG }).doc!;
    const { m, s } = setup(doc, { readOnly: true });
    expect([m('t_a_kick').disabled, s('t_a_kick').disabled, m('t_a_kick').getAttribute('aria-pressed')]).toEqual([true, true, 'true']);
  });
});

describe('the lanes', () => {
  it('a row that is not heard is drawn dimmed', () => {
    const doc = applyOps(seeded(), [{ op: 'set_track_mute', trackId: T('t_a_kick'), muted: true }], { catalog: CATALOG }).doc!;
    const model = buildTimelineModel(doc, CATALOG);
    expect([...model.silent]).toEqual(['t_a_kick']);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const fills: Array<[number, number, unknown, number]> = [];
    const state = { fillStyle: '' as unknown, globalAlpha: 1 };
    const ctx = new Proxy(state as unknown as CanvasRenderingContext2D, {
      get: (_t, prop: string) =>
        prop in state
          ? (state as Record<string, unknown>)[prop]
          : (...args: number[]) => {
              if (prop === 'fillRect') fills.push([args[1], args[3], state.fillStyle, state.globalAlpha]);
            },
      set: (_t, prop: string, v) => {
        (state as Record<string, unknown>)[prop] = v;
        return true;
      },
    });
    drawLanes(ctx, { model, layout, pxPerBeat: 10, theme: DEFAULT_THEME, viewport: { x: 0, y: 0, width: 1000, height: 400 }, selection: new Set(), dimmed: model.silent });
    const veil = (trackId: string) => {
      const r = layout.byTrack.get(T(trackId))!;
      return fills.some(([y, h, style, alpha]) => y === r.top && h === r.height - 1 && style === DEFAULT_THEME.background && alpha === 0.6);
    };
    expect([veil('t_a_kick'), veil('t_a_bass')]).toEqual([true, false]);
  });
});
