/**
 * The desktop app is unchanged under a mouse (S-197): with the desktop host's
 * props (no `touchLayout`) a mouse never reaches a touch path — holding still
 * opens no menu, a drag on empty lanes draws a marquee (never scrolls), a
 * drag on the strip selects sections, the rows keep their M / S buttons and
 * the corner keeps the tool button.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RegionSelection } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline } from '../editor/ArrangerTimeline';
import { buildRowLayout, buildTimelineModel, cellCenter } from '../editor/model';
import { CATALOG, seeded, T } from './fixtures';

const ZOOM = 10;
const mouse = (x: number, y: number) => ({ clientX: x, clientY: y, pointerType: 'mouse', pointerId: 1, button: 0 });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('the desktop host under a mouse', () => {
  it('no touch path: holds open nothing, lanes drags select, strip drags select sections, desktop controls stay', () => {
    const regions: Array<RegionSelection | null> = [];
    const selections: string[][] = [];
    const doc = seeded();
    const { container } = render(
      <ArrangerTimeline
        doc={doc}
        catalog={CATALOG}
        zoom={ZOOM}
        onOps={() => undefined}
        capabilities={{ treatments: true }}
        onRegionSelectionChange={(r) => regions.push(r)}
        onSelectionChange={(ids) => selections.push(ids)}
      />
    );
    const lanes = container.querySelector('[data-sas-part="lanes"]') as HTMLElement;
    const row = container.querySelector('[data-sas-part="track"][data-track-id="t_a_kick"]') as HTMLElement;
    const header = container.querySelector('[data-instance-id="arr:i2"]') as HTMLElement;
    const strip = container.querySelector('[data-sas-part="strip"]') as HTMLElement;
    const model = buildTimelineModel(doc, CATALOG);
    const layout = buildRowLayout(model, new Set(), { rowHeight: 22, groupHeight: 20 });
    const cell = (trackId: string, i: number, bar: number) => cellCenter(model, layout, ZOOM, T(trackId), { instanceIndex: i, bar });

    // Held still on a name, a header, a run: no menu ever opens.
    for (const [el, x, y] of [[row, 20, 30], [header, 200, 10], [lanes, cell('t_a_kick', 0, 2).x, cell('t_a_kick', 0, 2).y]] as const) {
      fireEvent.pointerDown(el, mouse(x, y));
      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(screen.queryByRole('menu')).toBeNull();
      fireEvent.pointerUp(window, mouse(x, y));
    }

    // A drag on empty lanes is a marquee, and nothing scrolls.
    const a = cell('t_a_kick', 1, 2);
    const b = cell('t_a_bass', 1, 4);
    fireEvent.pointerDown(lanes, mouse(a.x, a.y));
    fireEvent.pointerMove(lanes, mouse(b.x, b.y));
    fireEvent.pointerUp(lanes, mouse(b.x, b.y));
    expect([lanes.scrollLeft, lanes.scrollTop]).toEqual([0, 0]);
    expect(regions.at(-1)?.spans.map((sp) => sp.trackId)).toEqual(['t_a_kick', 't_a_bass']);

    // A drag across the strip's empty space selects the sections it crosses.
    fireEvent.pointerDown(strip, mouse(5, 10));
    fireEvent.pointerMove(window, mouse(250, 10));
    fireEvent.pointerUp(window, mouse(250, 10));
    expect(selections.at(-1)).toEqual(['arr:i1', 'arr:i2']);

    // The desktop's controls.
    expect(row.querySelector('[data-sas-part="mute"]')).not.toBeNull();
    expect(row.querySelector('[data-sas-part="mute-state"]')).toBeNull();
    expect(container.querySelector('[data-sas-part="tool-toggle"]')).not.toBeNull();
  });
});
