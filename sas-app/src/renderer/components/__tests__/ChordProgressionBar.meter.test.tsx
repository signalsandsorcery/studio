/**
 * ChordProgressionBar — meter-aware grid (Migration 078, P7).
 *
 * The legacy 4/4 behavior is pinned by ChordProgressionBar.test.tsx (which
 * must keep passing UNCHANGED — 4/4 renders exactly the pre-meter DOM). This
 * suite covers the new `timeSignature` prop:
 *  - 3/4 renders 3 cells per bar (testids chord-beat-N-0..2, no -3)
 *  - 6/8 renders 6 cells with an accent-group boundary marker at slot 3
 *  - 4/4 (default) emits NO group markers and keeps the legacy cell classes
 *  - 12/8 uses the narrower cell padding instead of horizontal scroll
 *  - the preview player is invoked with the scene meter
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';

jest.mock('../../../music-engine/harmonic-rules-engine', () => ({
  getDiatonicChords: jest.fn(() => [
    { degree: 1, root: 'C', chord: 'C:maj' },
    { degree: 4, root: 'F', chord: 'F:maj' },
    { degree: 5, root: 'G', chord: 'G:maj' },
  ]),
}));

// Spy on the preview player so the meter pass-through is observable.
const mockPlay = jest.fn().mockResolvedValue(undefined);
const mockStop = jest.fn();
jest.mock('../../services/chord-preview-player', () => ({
  ChordPreviewPlayer: jest.fn().mockImplementation(() => ({
    play: mockPlay,
    stop: mockStop,
    isPlaying: jest.fn().mockReturnValue(false),
    addListener: jest.fn().mockReturnValue(() => undefined),
    dispose: jest.fn(),
  })),
}));

import { ChordProgressionBar, ChordProgressionBarProps } from '../ChordProgressionBar';

/** bars × slotsPerBar dense grid of a single chord. */
function denseChords(bars: number, slotsPerBar: number, chord = 'C:maj'): string[] {
  return Array(bars * slotsPerBar).fill(chord);
}

function makeProps(overrides?: Partial<ChordProgressionBarProps>): ChordProgressionBarProps {
  return {
    progression: {
      key: { tonic: 'C', mode: 'major' as const },
      chords: denseChords(4, 4),
      barsPerChord: 1,
      locked: false,
    },
    onRefreshKey: jest.fn(),
    onRefreshChords: jest.fn(),
    onChordChange: jest.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  mockPlay.mockClear();
});

describe('ChordProgressionBar — 3/4 grid', () => {
  it('renders 3 cells per bar with testids chord-beat-N-0..2', () => {
    render(
      <ChordProgressionBar
        {...makeProps({
          progression: {
            key: { tonic: 'C', mode: 'major' as const },
            chords: denseChords(4, 3),
            barsPerChord: 1,
            locked: false,
          },
          bars: 4,
          timeSignature: '3/4',
        })}
      />
    );

    expect(screen.getAllByTestId(/^chord-bar-\d+$/)).toHaveLength(4);
    for (let bar = 0; bar < 4; bar++) {
      expect(screen.getByTestId(`chord-beat-${bar}-0`)).toBeTruthy();
      expect(screen.getByTestId(`chord-beat-${bar}-1`)).toBeTruthy();
      expect(screen.getByTestId(`chord-beat-${bar}-2`)).toBeTruthy();
      expect(screen.queryByTestId(`chord-beat-${bar}-3`)).toBeNull();
    }
  });

  it('is a single accent group — no group-boundary markers', () => {
    const { container } = render(
      <ChordProgressionBar
        {...makeProps({
          progression: {
            key: { tonic: 'C', mode: 'major' as const },
            chords: denseChords(2, 3),
            barsPerChord: 1,
            locked: false,
          },
          bars: 2,
          timeSignature: '3/4',
        })}
      />
    );
    expect(container.querySelectorAll('[data-group-start="true"]')).toHaveLength(0);
  });

  it('sizes the defensive row count by the meter (6 slots = 2 bars of 3/4)', () => {
    // 6 chords in 3/4 is exactly 2 bars — the stale-bars fallback must divide
    // by cellsPerBar (3), not the legacy 4 (which would round to 1 row).
    render(
      <ChordProgressionBar
        {...makeProps({
          progression: {
            key: { tonic: 'C', mode: 'major' as const },
            chords: denseChords(2, 3),
            barsPerChord: 1,
            locked: false,
          },
          bars: 2,
          timeSignature: '3/4',
        })}
      />
    );
    expect(screen.getAllByTestId(/^chord-bar-\d+$/)).toHaveLength(2);
  });
});

describe('ChordProgressionBar — 6/8 grid', () => {
  it('renders 6 cells per bar with a group boundary at slot 3', () => {
    render(
      <ChordProgressionBar
        {...makeProps({
          progression: {
            key: { tonic: 'C', mode: 'major' as const },
            chords: denseChords(2, 6),
            barsPerChord: 1,
            locked: false,
          },
          bars: 2,
          timeSignature: '6/8',
        })}
      />
    );

    for (let bar = 0; bar < 2; bar++) {
      for (let slot = 0; slot < 6; slot++) {
        expect(screen.getByTestId(`chord-beat-${bar}-${slot}`)).toBeTruthy();
      }
      expect(screen.queryByTestId(`chord-beat-${bar}-6`)).toBeNull();

      // 6/8 groups as 3+3 → the second pulse starts at slot 3.
      const boundary = screen.getByTestId(`chord-beat-${bar}-3`);
      expect(boundary.getAttribute('data-group-start')).toBe('true');
      expect(boundary.className).toContain('ml-1');
      for (const slot of [0, 1, 2, 4, 5]) {
        const cell = screen.getByTestId(`chord-beat-${bar}-${slot}`);
        expect(cell.getAttribute('data-group-start')).toBeNull();
        expect(cell.className).not.toContain('ml-1');
      }
    }
  });

  it('marks group boundaries on empty placeholder cells too', () => {
    // Cleared progression (meter change drops the chords): the pads must keep
    // the 3+3 geometry so the grid shape reads correctly before regen.
    const { container } = render(
      <ChordProgressionBar
        {...makeProps({
          progression: {
            key: { tonic: 'C', mode: 'major' as const },
            chords: [],
            barsPerChord: 1,
            locked: false,
          },
          bars: 2,
          timeSignature: '6/8',
        })}
      />
    );
    const pads = container.querySelectorAll('[data-testid="chord-display"] .bg-sas-bg');
    expect(pads).toHaveLength(12); // 2 bars × 6 slots, all placeholders
    expect(container.querySelectorAll('[data-group-start="true"]')).toHaveLength(2); // one per bar
  });
});

describe('ChordProgressionBar — 4/4 default stays legacy', () => {
  it('renders 4 cells per bar with the exact legacy cell classes and no group markers', () => {
    const { container } = render(<ChordProgressionBar {...makeProps()} />);

    expect(screen.getByTestId('chord-beat-0-3')).toBeTruthy();
    expect(screen.queryByTestId('chord-beat-0-4')).toBeNull();
    expect(container.querySelectorAll('[data-group-start]')).toHaveLength(0);

    // Byte-level class pin: the meter refactor must not perturb the 4/4 DOM
    // (clickable, non-playing, non-picked cell).
    expect(screen.getByTestId('chord-beat-0-0').className).toBe(
      'flex-1 text-center border rounded-sm px-1 py-0.5 text-xs min-w-0 transition-colors cursor-pointer hover:border-sas-accent bg-sas-panel border-sas-border text-sas-text'
    );
  });

  it('an explicit timeSignature="4/4" is identical to omitting the prop', () => {
    const { container: withProp } = render(
      <ChordProgressionBar {...makeProps({ timeSignature: '4/4' })} />
    );
    const { container: withoutProp } = render(<ChordProgressionBar {...makeProps()} />);
    expect(withProp.innerHTML).toBe(withoutProp.innerHTML);
  });
});

describe('ChordProgressionBar — 12/8 density', () => {
  it('uses the narrower cell padding for meters wider than 8 slots', () => {
    render(
      <ChordProgressionBar
        {...makeProps({
          progression: {
            key: { tonic: 'C', mode: 'major' as const },
            chords: denseChords(2, 12),
            barsPerChord: 1,
            locked: false,
          },
          bars: 2,
          timeSignature: '12/8',
        })}
      />
    );
    const cell = screen.getByTestId('chord-beat-0-0');
    expect(cell.className).toContain('px-0.5');
    expect(cell.className).not.toContain('px-1 ');
    // 12/8 groups as 3+3+3+3 → boundaries at slots 3, 6, 9.
    for (const slot of [3, 6, 9]) {
      expect(screen.getByTestId(`chord-beat-0-${slot}`).getAttribute('data-group-start')).toBe('true');
    }
  });
});

describe('ChordProgressionBar — preview meter pass-through', () => {
  it('passes the scene meter to the preview player', async () => {
    render(
      <ChordProgressionBar
        {...makeProps({
          progression: {
            key: { tonic: 'C', mode: 'major' as const },
            chords: denseChords(2, 6),
            barsPerChord: 1,
            locked: false,
          },
          bars: 2,
          timeSignature: '6/8',
          tempo: 120,
        })}
      />
    );

    fireEvent.click(screen.getByTestId('chord-preview-button'));
    expect(mockPlay).toHaveBeenCalledWith(
      expect.objectContaining({ bpm: 120, timeSignature: '6/8' })
    );
  });
});

describe('ChordProgressionBar — a running preview and a re-read of the project', () => {
  // The page reads the project again 500 ms after every edit and hands over an equal progression in a new array.
  it('keeps playing when equal chords arrive in a new array, and stops when the chords, tempo or meter change', () => {
    const chords = denseChords(4, 4);
    const props = makeProps({ tempo: 108 });
    const { rerender } = render(<ChordProgressionBar {...props} />);
    fireEvent.click(screen.getByTestId('chord-preview-button'));
    expect(mockPlay).toHaveBeenCalledTimes(1);
    mockStop.mockClear();

    rerender(<ChordProgressionBar {...props} progression={{ ...props.progression, chords: [...chords] }} />);
    expect(mockStop).not.toHaveBeenCalled();

    const changed = [...chords];
    changed[4] = 'F:maj';
    rerender(<ChordProgressionBar {...props} progression={{ ...props.progression, chords: changed }} />);
    expect(mockStop).toHaveBeenCalledTimes(1);

    rerender(<ChordProgressionBar {...props} tempo={96} progression={{ ...props.progression, chords: changed }} />);
    expect(mockStop).toHaveBeenCalledTimes(2);

    rerender(<ChordProgressionBar {...props} tempo={96} timeSignature="3/4" progression={{ ...props.progression, chords: changed }} />);
    expect(mockStop).toHaveBeenCalledTimes(3);
  });
});
