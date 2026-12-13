/**
 * Coverage for the SDK piano-roll's note-length resize — the pure
 * `resizeNoteDuration` helper and the right-edge drag interaction it powers in
 * the drum / instrument / synth Edit tabs. sas-app consumes the built SDK via
 * the @signalsandsorcery/plugin-sdk file: dep, so this exercises the shipped
 * dist exactly as the panels do.
 *
 * jsdom note: getBoundingClientRect() returns all-zeros, so grid-local pixels
 * equal the clientX/clientY we pass — coordinates below are therefore both the
 * screen and the grid-local position.
 */
import React, { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { PianoRollEditor, resizeNoteDuration } from '@signalsandsorcery/plugin-sdk';
import type { PluginMidiNote } from '@signalsandsorcery/plugin-sdk';

// jsdom ships no PointerEvent, so fireEvent.pointer* would drop clientX/clientY
// and every drag would read as a zero-distance click. Back it with MouseEvent
// (which jsdom honors coords on) so the drag math gets real pixels. Electron /
// Chromium has PointerEvent natively — this is a test-env shim only.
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

// PX_PER_BEAT in the SDK is 24 — a 1-beat note spans 0..24px at startBeat 0.
const PX_PER_BEAT = 24;

describe('resizeNoteDuration (pure helper)', () => {
  it('grows a note to the snapped end beat under the pointer', () => {
    // Right edge dragged to 72px = beat 3; note starts at beat 0 → 3 beats long.
    expect(resizeNoteDuration(0, 3 * PX_PER_BEAT, 1, 4, 4)).toBe(3);
  });

  it('snaps the end to the nearest step', () => {
    // 60px = beat 2.5; snap 1/8 (0.5) keeps the half → 2.5 beats.
    expect(resizeNoteDuration(0, 60, 0.5, 4, 4)).toBe(2.5);
    // Same pixel, snap 1/4 (1.0) rounds 2.5 → 3 beats.
    expect(resizeNoteDuration(0, 60, 1, 4, 4)).toBe(3);
  });

  it('clamps to a minimum of one step when dragged back past the start', () => {
    // Pointer left of the note start still leaves one snap step of length.
    expect(resizeNoteDuration(2, 0, 1, 4, 4)).toBe(1);
    expect(resizeNoteDuration(0, -500, 0.25, 4, 4)).toBe(0.25);
  });

  it('never extends past the grid right edge (bars * beatsPerBar)', () => {
    expect(resizeNoteDuration(0, 99999, 1, 4, 4)).toBe(16); // 4 bars × 4 = 16 beats
    expect(resizeNoteDuration(4, 99999, 1, 2, 4)).toBe(4); // grid 8 beats, start 4 → 4 left
  });
});

describe('PianoRollEditor — right-edge resize interaction', () => {
  const note = (over: Partial<PluginMidiNote> = {}): PluginMidiNote => ({
    pitch: 60,
    startBeat: 0,
    durationBeats: 1,
    velocity: 100,
    channel: 0,
    ...over,
  });

  // Controlled wrapper mirroring how the panels drive the editor: onChange feeds
  // the next note list straight back in, so successive pointermoves accumulate.
  function Harness({
    initial,
    onChangeSpy,
    snap = 1,
  }: {
    initial: PluginMidiNote[];
    onChangeSpy: (n: PluginMidiNote[]) => void;
    snap?: number;
  }): React.ReactElement {
    const [notes, setNotes] = useState<PluginMidiNote[]>(initial);
    return (
      <PianoRollEditor
        notes={notes}
        onChange={(n) => {
          onChangeSpy(n);
          setNotes(n);
        }}
        bars={4}
        bpm={120}
        snap={snap}
        autoFit={false}
        minPitch={48}
        maxPitch={72}
      />
    );
  }

  const lastCall = (spy: jest.Mock): PluginMidiNote[] => spy.mock.calls.at(-1)![0];

  it('lengthens a note when its right-edge handle is dragged out', () => {
    const onChange = jest.fn();
    render(<Harness initial={[note()]} onChangeSpy={onChange} />);

    const grid = screen.getByTestId('sdk-pr-grid');
    const handle = screen.getByTestId('sdk-pr-note-resize');

    // Press the handle at the note's right edge (beat 1 = 24px), drag to beat 3.
    fireEvent.pointerDown(handle, { clientX: 1 * PX_PER_BEAT, clientY: 6 });
    fireEvent.pointerMove(grid, { clientX: 3 * PX_PER_BEAT, clientY: 6 });
    fireEvent.pointerUp(grid, { clientX: 3 * PX_PER_BEAT, clientY: 6 });

    const result = lastCall(onChange);
    expect(result).toHaveLength(1); // resized, not deleted
    expect(result[0].durationBeats).toBe(3);
    expect(result[0].startBeat).toBe(0); // start + pitch untouched by a resize
    expect(result[0].pitch).toBe(60);

    // The rendered note reflects the new length.
    expect(screen.getByTestId('sdk-pr-note').getAttribute('data-duration-beats')).toBe('3');
  });

  it('does not resize until the pointer clears the dead zone', () => {
    const onChange = jest.fn();
    render(<Harness initial={[note({ durationBeats: 2 })]} onChangeSpy={onChange} />);

    const grid = screen.getByTestId('sdk-pr-grid');
    const handle = screen.getByTestId('sdk-pr-note-resize');

    // A 2px nudge (< DRAG_DEAD_ZONE of 4) must not emit a resize.
    fireEvent.pointerDown(handle, { clientX: 48, clientY: 6 });
    fireEvent.pointerMove(grid, { clientX: 50, clientY: 6 });
    expect(onChange).not.toHaveBeenCalled();
    // …and releasing without travel is a click → delete (same as the note body).
    fireEvent.pointerUp(grid, { clientX: 50, clientY: 6 });
    expect(lastCall(onChange)).toHaveLength(0);
  });

  it('still MOVES (not resizes) when the note body is pressed', () => {
    const onChange = jest.fn();
    render(<Harness initial={[note()]} onChangeSpy={onChange} />);

    const grid = screen.getByTestId('sdk-pr-grid');
    const noteEl = screen.getByTestId('sdk-pr-note');

    // Press the body (the note element itself, not the resize handle) and drag.
    fireEvent.pointerDown(noteEl, { clientX: 2, clientY: 6 });
    fireEvent.pointerMove(grid, { clientX: 2, clientY: 30 });
    fireEvent.pointerUp(grid, { clientX: 2, clientY: 30 });

    const result = lastCall(onChange);
    expect(result).toHaveLength(1);
    expect(result[0].durationBeats).toBe(1); // length unchanged → took the move path
    expect(result[0].pitch).not.toBe(60); // pitch followed the pointer row
  });
});
