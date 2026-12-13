/**
 * ChordProgressionBar — per-beat editing (sub-bar chords).
 *
 * Editing happens at the grid's native resolution: clicking a beat cell opens
 * the picker scoped to THAT BEAT and selection fires
 * onChordChange(barIndex, chord, [beat, beat + 1]). There is no whole-bar
 * gesture — changing a full bar means editing each of its 4 cells (user
 * decision, 2026-07-10). Basic picker mechanics are pinned by
 * ChordProgressionBar.test.tsx; this suite covers the beat-scoping specifics.
 */

import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { ChordProgressionBar, type ChordProgressionBarProps } from '../ChordProgressionBar';

// jsdom lacks AudioContext; the preview player is instantiated lazily so the
// grid renders fine without it.

function makeProgression(chords: string[]): ChordProgressionBarProps['progression'] {
  return {
    key: { tonic: 'C', mode: 'major' },
    chords,
    barsPerChord: 1,
    locked: false,
  };
}

const perBeat = (perBar: string[]): string[] => perBar.flatMap((c) => [c, c, c, c]);

describe('ChordProgressionBar per-beat editing', () => {
  it('clicking a beat cell opens the picker scoped to that beat', () => {
    const onChordChange = jest.fn();
    render(
      <ChordProgressionBar
        progression={makeProgression(perBeat(['C:maj', 'F:maj', 'G:maj', 'C:maj']))}
        onRefreshKey={jest.fn()}
        onRefreshChords={jest.fn()}
        onChordChange={onChordChange}
        bars={4}
      />,
    );

    // Click beat 3 (index 2) of bar 2 (index 1).
    fireEvent.click(screen.getByTestId('chord-beat-1-2'));
    expect(screen.getByTestId('chord-picker-1')).toBeTruthy();
    expect(screen.getByTestId('chord-picker-beat-scope-1').textContent).toContain('beat 3');
  });

  it('selecting a chord fires onChordChange with that single beat range', () => {
    const onChordChange = jest.fn();
    render(
      <ChordProgressionBar
        progression={makeProgression(perBeat(['C:maj', 'F:maj', 'G:maj', 'C:maj']))}
        onRefreshKey={jest.fn()}
        onRefreshChords={jest.fn()}
        onChordChange={onChordChange}
        bars={4}
      />,
    );

    fireEvent.click(screen.getByTestId('chord-beat-1-2'));
    fireEvent.click(screen.getByTestId('chord-option-G:maj'));

    expect(onChordChange).toHaveBeenCalledTimes(1);
    expect(onChordChange).toHaveBeenCalledWith(1, 'G:maj', [2, 3]);
  });

  it('clicking a different beat in the same bar retargets the picker', () => {
    const onChordChange = jest.fn();
    render(
      <ChordProgressionBar
        progression={makeProgression(perBeat(['C:maj', 'F:maj', 'G:maj', 'C:maj']))}
        onRefreshKey={jest.fn()}
        onRefreshChords={jest.fn()}
        onChordChange={onChordChange}
        bars={4}
      />,
    );

    fireEvent.click(screen.getByTestId('chord-beat-2-0'));
    expect(screen.getByTestId('chord-picker-beat-scope-2').textContent).toContain('beat 1');
    fireEvent.click(screen.getByTestId('chord-beat-2-3'));
    expect(screen.getByTestId('chord-picker-beat-scope-2').textContent).toContain('beat 4');

    fireEvent.click(screen.getByTestId('chord-option-A:min'));
    expect(onChordChange).toHaveBeenCalledWith(2, 'A:min', [3, 4]);
  });

  it('picker highlights the chord of the TARGETED beat, not the downbeat', () => {
    const chords = perBeat(['C:maj', 'F:maj', 'G:maj', 'C:maj']);
    // Bar 2: F F G7 G7 — beat 3's chord differs from the downbeat.
    chords[6] = 'G:maj';
    chords[7] = 'G:maj';
    render(
      <ChordProgressionBar
        progression={makeProgression(chords)}
        onRefreshKey={jest.fn()}
        onRefreshChords={jest.fn()}
        onChordChange={jest.fn()}
        bars={4}
      />,
    );

    fireEvent.click(screen.getByTestId('chord-beat-1-2'));
    expect(screen.getByTestId('chord-option-G:maj').className).toContain('bg-sas-accent');
    expect(screen.getByTestId('chord-option-F:maj').className).not.toContain('bg-sas-accent');
  });

  it('renders distinct chords per beat cell for sub-bar data', () => {
    const chords = perBeat(['C:maj', 'F:maj', 'G:maj', 'C:maj']);
    // Bar 2 (beats 4-7) gets a mid-bar change: F F G7 G7
    chords[6] = 'G:7';
    chords[7] = 'G:7';
    render(
      <ChordProgressionBar
        progression={makeProgression(chords)}
        onRefreshKey={jest.fn()}
        onRefreshChords={jest.fn()}
        bars={4}
      />,
    );
    expect(screen.getByTestId('chord-beat-1-1').textContent).toBe('F:maj');
    expect(screen.getByTestId('chord-beat-1-2').textContent).toBe('G:7');
  });
});
