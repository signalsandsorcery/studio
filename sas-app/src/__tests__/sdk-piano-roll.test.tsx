/**
 * Interaction + rendering coverage for the SDK piano-roll editor and its
 * appearance as the track drawer's Edit tab. Complements the dedicated
 * resize (sdk-piano-roll-resize) and centering (sdk-piano-roll-centering)
 * suites and the pure-math suite (sdk-piano-roll-math). sas-app drives the
 * built @signalsandsorcery/plugin-sdk dist, exactly as the drum / instrument /
 * synth panels do.
 *
 * jsdom note: getBoundingClientRect() returns all-zeros, so a grid-local pixel
 * equals the clientX/clientY we pass — the coordinates below are therefore both
 * screen and grid-local. ROW_HEIGHT is 12 and PX_PER_BEAT is 24, so pitch 60 in
 * a window topped at 84 sits at y = (84-60)*12 = 288, and beat 2 at x = 48.
 */
import React, { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  PianoRollEditor,
  TrackRow,
  type PianoRollEditorProps,
  type DrawerTab,
  type SDKTrackRowProps,
  type PluginHost,
} from '@signalsandsorcery/plugin-sdk';

/** Minimal host stub that enables the FX tab (3rd-party FX surface). */
const fxHost = (): PluginHost =>
  ({
    getTrackExternalFx: async (): Promise<unknown[]> => [],
    getAvailableFx: async (): Promise<unknown[]> => [],
  }) as unknown as PluginHost;
import type { PluginMidiNote } from '@signalsandsorcery/plugin-sdk';

// jsdom ships no PointerEvent, so fireEvent.pointer* would drop clientX/clientY
// and every drag/click would read as a zero-coordinate event. Back it with
// MouseEvent (which jsdom honors coords on). Electron/Chromium has PointerEvent
// natively — this is a test-env shim only.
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

const PX_PER_BEAT = 24;
const ROW_HEIGHT = 12;

const note = (over: Partial<PluginMidiNote> = {}): PluginMidiNote => ({
  pitch: 60,
  startBeat: 0,
  durationBeats: 1,
  velocity: 100,
  channel: 0,
  ...over,
});

// Controlled wrapper mirroring how the panels drive the editor: onChange feeds
// the next list straight back in. A fixed [36,84] window (autoFit off) keeps the
// geometry deterministic. Extra props override the defaults but never `notes` /
// `onChange` (those stay controlled).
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
      bars={4}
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

const lastCall = (spy: jest.Mock): PluginMidiNote[] => spy.mock.calls.at(-1)![0];

describe('PianoRollEditor — rendering', () => {
  it('positions a note from its pitch + startBeat (data attrs + pixels)', () => {
    render(<Controlled initial={[note({ pitch: 60, startBeat: 2, durationBeats: 1 })]} />);
    const el = screen.getByTestId('sdk-pr-note');
    expect(el.getAttribute('data-pitch')).toBe('60');
    expect(el.getAttribute('data-start-beat')).toBe('2');
    expect(el.getAttribute('data-duration-beats')).toBe('1');
    expect(el.style.left).toBe(`${2 * PX_PER_BEAT}px`); // 48px
    expect(el.style.top).toBe(`${(84 - 60) * ROW_HEIGHT}px`); // 288px
    expect(el.style.width).toBe(`${1 * PX_PER_BEAT}px`); // 24px
  });

  it('renders one keyboard-gutter row per visible pitch (hi-lo+1)', () => {
    render(<Controlled initial={[note()]} />);
    // Window [36,84] → 49 rows.
    expect(screen.getAllByTestId('sdk-pr-key')).toHaveLength(49);
  });

  it('shows a live note count (singular vs plural)', () => {
    const { unmount } = render(<Controlled initial={[note()]} />);
    expect(screen.getByTestId('sdk-pr-note-count').textContent).toBe('1 note');
    unmount();
    render(<Controlled initial={[note({ pitch: 60 }), note({ pitch: 64 })]} />);
    expect(screen.getByTestId('sdk-pr-note-count').textContent).toBe('2 notes');
  });

  it('renders the empty-state hint when there are no notes', () => {
    render(<Controlled initial={[]} />);
    expect(screen.getByTestId('sdk-pr-empty')).toBeTruthy();
    expect(screen.queryByTestId('sdk-pr-note')).toBeNull();
  });
});

describe('PianoRollEditor — editing', () => {
  it('adds a note on an empty-cell click, with snap defaults + audition', () => {
    const onChange = jest.fn();
    const onAuditionNote = jest.fn();
    render(<Controlled onChangeSpy={onChange} onAuditionNote={onAuditionNote} />);

    const grid = screen.getByTestId('sdk-pr-grid');
    // Click pitch 60 (y=288), beat 2 (x=48). No drag → add.
    fireEvent.pointerDown(grid, { clientX: 48, clientY: 288 });
    fireEvent.pointerUp(grid, { clientX: 48, clientY: 288 });

    expect(lastCall(onChange)).toEqual([
      { pitch: 60, startBeat: 2, durationBeats: 1, velocity: 100, channel: 0 },
    ]);
    // Audition fires with the new pitch, default velocity, and snap-length ms
    // (snap 1 @ 120bpm = 1*(60/120)*1000 = 500ms).
    expect(onAuditionNote).toHaveBeenCalledWith(60, 100, 500);
    // And it actually renders.
    expect(screen.getByTestId('sdk-pr-note').getAttribute('data-pitch')).toBe('60');
  });

  it('deletes a note when its body is clicked without dragging', () => {
    const onChange = jest.fn();
    render(<Controlled initial={[note()]} onChangeSpy={onChange} />);

    const noteEl = screen.getByTestId('sdk-pr-note');
    const grid = screen.getByTestId('sdk-pr-grid');
    fireEvent.pointerDown(noteEl, { clientX: 2, clientY: 288 });
    fireEvent.pointerUp(grid, { clientX: 2, clientY: 288 }); // no travel → delete

    expect(lastCall(onChange)).toHaveLength(0);
    expect(screen.queryByTestId('sdk-pr-note')).toBeNull();
  });

  it('moves a note (pitch + snapped beat) when its body is dragged past the dead zone', () => {
    const onChange = jest.fn();
    render(<Controlled initial={[note({ pitch: 72, startBeat: 0 })]} onChangeSpy={onChange} />);

    const noteEl = screen.getByTestId('sdk-pr-note');
    const grid = screen.getByTestId('sdk-pr-grid');
    // Press the body (pitch 72 row top = 144), drag to x=50 (beat ~2.08→snap 2),
    // y=288 (pitch 60).
    fireEvent.pointerDown(noteEl, { clientX: 2, clientY: 144 });
    fireEvent.pointerMove(grid, { clientX: 50, clientY: 288 });
    fireEvent.pointerUp(grid, { clientX: 50, clientY: 288 });

    const result = lastCall(onChange);
    expect(result).toHaveLength(1);
    expect(result[0].pitch).toBe(60);
    expect(result[0].startBeat).toBe(2); // 50/24 = 2.08 → snap 1 → 2
    expect(result[0].durationBeats).toBe(1); // length untouched by a move
  });

  it('sounds each new pitch of a drag once, with the note\'s own velocity and length, and no sideways move', () => {
    const onAuditionNote = jest.fn();
    render(<Controlled initial={[note({ pitch: 72, velocity: 90, durationBeats: 2 })]} onAuditionNote={onAuditionNote} />);
    const grid = screen.getByTestId('sdk-pr-grid');
    fireEvent.pointerDown(screen.getByTestId('sdk-pr-note'), { clientX: 2, clientY: 144 });
    fireEvent.pointerMove(grid, { clientX: 50, clientY: 144 }); // sideways
    fireEvent.pointerMove(grid, { clientX: 50, clientY: 288 }); // to 60
    fireEvent.pointerMove(grid, { clientX: 74, clientY: 289 }); // sideways on 60
    fireEvent.pointerMove(grid, { clientX: 74, clientY: 276 }); // to 61
    fireEvent.pointerUp(grid, { clientX: 74, clientY: 276 });
    expect(onAuditionNote.mock.calls).toEqual([[60, 90, 1000], [61, 90, 1000]]);
  });
});

describe('PianoRollEditor — octave shift', () => {
  it('transposes the whole clip up +12, clamping at 127', () => {
    const onChange = jest.fn();
    render(<Controlled initial={[note({ pitch: 60 }), note({ pitch: 120 })]} onChangeSpy={onChange} />);
    fireEvent.click(screen.getByTestId('sdk-pr-octave-up'));
    expect(lastCall(onChange).map((n) => n.pitch)).toEqual([72, 127]); // 132 → 127
  });

  it('transposes the whole clip down −12, clamping at 0', () => {
    const onChange = jest.fn();
    render(<Controlled initial={[note({ pitch: 60 }), note({ pitch: 5 })]} onChangeSpy={onChange} />);
    fireEvent.click(screen.getByTestId('sdk-pr-octave-down'));
    expect(lastCall(onChange).map((n) => n.pitch)).toEqual([48, 0]); // -7 → 0
  });

  it('disables the octave buttons when there are no notes', () => {
    render(<Controlled initial={[]} />);
    expect((screen.getByTestId('sdk-pr-octave-up') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('sdk-pr-octave-down') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('PianoRollEditor — snap selector', () => {
  it('re-quantizes added notes after the snap step changes', () => {
    const onChange = jest.fn();
    const onSnapChange = jest.fn();
    render(<Controlled snap={0.25} onChangeSpy={onChange} onSnapChange={onSnapChange} />);

    const select = screen.getByTestId('sdk-pr-snap') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '1' } });
    expect(onSnapChange).toHaveBeenCalledWith(1);

    // x=30 = beat 1.25. With snap now 1 it rounds to beat 1 (snap 0.25 → 1.25).
    const grid = screen.getByTestId('sdk-pr-grid');
    fireEvent.pointerDown(grid, { clientX: 30, clientY: 288 });
    fireEvent.pointerUp(grid, { clientX: 30, clientY: 288 });

    expect(lastCall(onChange)[0].startBeat).toBe(1);
    expect(lastCall(onChange)[0].durationBeats).toBe(1); // new note length = snap
  });
});

describe('PianoRollEditor — disabled', () => {
  it('blocks adds, deletes, octave + snap when disabled', () => {
    const onChange = jest.fn();
    render(<Controlled initial={[note()]} onChangeSpy={onChange} disabled />);

    const grid = screen.getByTestId('sdk-pr-grid');
    // Click an empty cell → no add.
    fireEvent.pointerDown(grid, { clientX: 96, clientY: 100 });
    fireEvent.pointerUp(grid, { clientX: 96, clientY: 100 });
    // Click the existing note → no delete.
    const noteEl = screen.getByTestId('sdk-pr-note');
    fireEvent.pointerDown(noteEl, { clientX: 2, clientY: 288 });
    fireEvent.pointerUp(grid, { clientX: 2, clientY: 288 });

    expect(onChange).not.toHaveBeenCalled();
    expect((screen.getByTestId('sdk-pr-octave-up') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('sdk-pr-snap') as HTMLSelectElement).disabled).toBe(true);
    // The note stays put.
    expect(screen.getByTestId('sdk-pr-note')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Drawer integration — the Edit tab is wired purely by the presence of
// onNotesChange (mirrors the fx/pick/history/import callback-gating pattern).
// ---------------------------------------------------------------------------
describe('PianoRollEditor in the track drawer (TrackRow)', () => {
  function baseProps(overrides: Partial<SDKTrackRowProps> = {}): SDKTrackRowProps {
    return {
      track: { id: 't1', name: 'Lead', role: 'lead' },
      runtimeState: { muted: false, solo: false, volume: 0.75, pan: 0 },
      drawerOpen: true,
      drawerTab: 'fx',
      isGenerating: false,
      hasMidi: true,
      onDelete: jest.fn(),
      onMuteToggle: jest.fn(),
      onSoloToggle: jest.fn(),
      onVolumeChange: jest.fn(),
      onPanChange: jest.fn(),
      ...overrides,
    } as SDKTrackRowProps;
  }

  it('shows an Edit tab only when onNotesChange is wired', () => {
    const { unmount } = render(
      <TrackRow {...baseProps({ externalFxHost: fxHost(), onNotesChange: jest.fn(), editNotes: [] })} />,
    );
    expect(screen.getByTestId('sdk-drawer-tab-edit')).toBeTruthy();
    unmount();

    render(<TrackRow {...baseProps({ externalFxHost: fxHost() })} />);
    expect(screen.queryByTestId('sdk-drawer-tab-edit')).toBeNull();
  });

  it('switches to the piano roll and hides the FX body when Edit is clicked', () => {
    function Harness(): React.ReactElement {
      const [tab, setTab] = useState<DrawerTab>('fx');
      return (
        <TrackRow
          {...baseProps({
            drawerTab: tab,
            onTabChange: setTab,
            externalFxHost: fxHost(),
            onNotesChange: jest.fn(),
            editNotes: [note()],
            editBars: 4,
            editBpm: 120,
            editSnap: 1,
          })}
        />
      );
    }
    render(<Harness />);

    expect(screen.getByTestId('sdk-drawer-fx')).toBeTruthy();
    expect(screen.queryByTestId('sdk-piano-roll')).toBeNull();

    fireEvent.click(screen.getByTestId('sdk-drawer-tab-edit'));
    expect(screen.getByTestId('sdk-piano-roll')).toBeTruthy();
    expect(screen.queryByTestId('sdk-drawer-fx')).toBeNull();
  });

  it('routes an in-drawer note add back through onNotesChange', () => {
    const onNotesChange = jest.fn();
    function Harness(): React.ReactElement {
      const [notes, setNotes] = useState<PluginMidiNote[]>([]);
      return (
        <TrackRow
          {...baseProps({
            drawerTab: 'edit',
            externalFxHost: fxHost(),
            onNotesChange: (n: PluginMidiNote[]) => {
              onNotesChange(n);
              setNotes(n);
            },
            editNotes: notes,
            editBars: 4,
            editBpm: 120,
            editSnap: 1,
          })}
        />
      );
    }
    render(<Harness />);

    const grid = screen.getByTestId('sdk-pr-grid');
    fireEvent.pointerDown(grid, { clientX: 24, clientY: 288 }); // beat 1, pitch 60
    fireEvent.pointerUp(grid, { clientX: 24, clientY: 288 });

    expect(onNotesChange).toHaveBeenCalledTimes(1);
    expect(lastCall(onNotesChange)).toEqual([
      { pitch: 60, startBeat: 1, durationBeats: 1, velocity: 100, channel: 0 },
    ]);
  });
});
