/**
 * Width-stretch coverage for the SDK piano-roll editor: PX_PER_BEAT is a
 * MINIMUM, not a fixed scale. Short clips (e.g. 8 bars in a wide panel)
 * stretch to fill the scroll viewport's width; long clips (e.g. 16 bars)
 * keep the floor scale and overflow into a horizontal scroll. Complements
 * sdk-piano-roll (interaction), -resize, -centering, and -math suites.
 * sas-app drives the built @signalsandsorcery/plugin-sdk dist, exactly as
 * the panels do.
 *
 * jsdom note: clientWidth is 0 by default (→ floor scale, which is what the
 * sibling suites rely on). Here we mock the clientWidth getter so the
 * component measures a real viewport width. getBoundingClientRect() is
 * all-zeros, so grid-local pixels equal clientX/clientY.
 */
import React, { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  PianoRollEditor,
  effectivePxPerBeat,
  PX_PER_BEAT,
  GUTTER_W,
  type PianoRollEditorProps,
} from '@signalsandsorcery/plugin-sdk';
import type { PluginMidiNote } from '@signalsandsorcery/plugin-sdk';

// Same PointerEvent shim as sdk-piano-roll.test.tsx — jsdom has none.
if (typeof window.PointerEvent === 'undefined') {
  class PointerEventShim extends MouseEvent {
    readonly pointerId: number;
    constructor(type: string, params: PointerEventInit = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
    }
  }
  (window as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
    PointerEventShim as unknown as typeof PointerEvent;
}

const note = (over: Partial<PluginMidiNote> = {}): PluginMidiNote => ({
  pitch: 60,
  startBeat: 0,
  durationBeats: 1,
  velocity: 100,
  channel: 0,
  ...over,
});

function Controlled({
  initial = [],
  onChangeSpy,
  ...rest
}: Partial<PianoRollEditorProps> & {
  initial?: PluginMidiNote[];
  onChangeSpy?: (n: PluginMidiNote[]) => void;
}): React.ReactElement {
  const [notes, setNotes] = useState<PluginMidiNote[]>(initial);
  return (
    <PianoRollEditor
      bars={8}
      bpm={120}
      snap={1}
      autoFit={false}
      minPitch={36}
      maxPitch={84}
      {...rest}
      notes={notes}
      onChange={(n) => {
        onChangeSpy?.(n);
        setNotes(n);
      }}
    />
  );
}

/** Mock every element's clientWidth so the scroll viewport measures `w` px. */
function mockViewportWidth(w: number): void {
  jest.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(w);
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe('effectivePxPerBeat (pure)', () => {
  it('stretches beyond the floor when the clip is short for the container', () => {
    // 8 bars × 4 beats = 32 beats; 828px viewport − 28px gutter = 800px grid.
    expect(effectivePxPerBeat(828, 32)).toBe(25);
  });

  it('clamps to the PX_PER_BEAT floor when the clip would render tighter', () => {
    // 16 bars × 4 = 64 beats; 800/64 = 12.5 → floor wins → overflow scroll.
    expect(effectivePxPerBeat(828, 64)).toBe(PX_PER_BEAT);
  });

  it('returns exactly the floor at the break-even width', () => {
    expect(effectivePxPerBeat(GUTTER_W + 32 * PX_PER_BEAT, 32)).toBe(PX_PER_BEAT);
  });

  it('falls back to the floor for unmeasured containers and empty grids', () => {
    expect(effectivePxPerBeat(0, 32)).toBe(PX_PER_BEAT);
    expect(effectivePxPerBeat(GUTTER_W, 32)).toBe(PX_PER_BEAT);
    expect(effectivePxPerBeat(828, 0)).toBe(PX_PER_BEAT);
  });
});

describe('PianoRollEditor — width stretch', () => {
  it('stretches an 8-bar grid to fill the viewport width', () => {
    mockViewportWidth(828); // → 25 px/beat, grid = 32 × 25 = 800px
    render(<Controlled bars={8} initial={[note({ startBeat: 2, durationBeats: 1 })]} />);
    const grid = screen.getByTestId('sdk-pr-grid');
    expect(grid.style.width).toBe('800px');
    // Note geometry scales with the stretched px-per-beat.
    const el = screen.getByTestId('sdk-pr-note');
    expect(el.style.left).toBe('50px');
    expect(el.style.width).toBe('25px');
  });

  it('keeps the floor scale for a 16-bar grid (horizontal overflow)', () => {
    mockViewportWidth(828); // 64 beats × 24 = 1536px > 800px available
    render(<Controlled bars={16} initial={[note({ startBeat: 2 })]} />);
    expect(screen.getByTestId('sdk-pr-grid').style.width).toBe(`${64 * PX_PER_BEAT}px`);
    expect(screen.getByTestId('sdk-pr-note').style.left).toBe(`${2 * PX_PER_BEAT}px`);
  });

  it('maps clicks through the stretched scale when adding a note', () => {
    mockViewportWidth(828); // 25 px/beat
    const spy = jest.fn();
    render(<Controlled bars={8} onChangeSpy={spy} />);
    const grid = screen.getByTestId('sdk-pr-grid');
    // x=50 → beat 2 at 25px/beat (would be beat 2.08→2 at 24px too, so use a
    // coordinate that discriminates: x=175 → 175/25 = beat 7; at 24px/beat it
    // would snap to round(7.29) = 7 as well… use x=110 → 110/25 = 4.4 → 4,
    // while 110/24 = 4.58 → 5.
    fireEvent.pointerDown(grid, { clientX: 110, clientY: 288, pointerId: 1 });
    fireEvent.pointerUp(grid, { clientX: 110, clientY: 288, pointerId: 1 });
    expect(spy).toHaveBeenCalledTimes(1);
    const added = spy.mock.calls[0][0] as PluginMidiNote[];
    expect(added).toHaveLength(1);
    expect(added[0].startBeat).toBe(4); // stretched scale, not the 24px floor
    expect(added[0].pitch).toBe(60); // y = (84-60) × 12 = 288
  });
});
