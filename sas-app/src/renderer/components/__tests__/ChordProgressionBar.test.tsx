import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { ChordProgressionBar, ChordProgressionBarProps } from '../ChordProgressionBar';

const defaultProgression: ChordProgressionBarProps['progression'] = {
  key: { tonic: 'C', mode: 'major' as const },
  chords: [
    'C:maj', 'C:maj', 'C:maj', 'C:maj',
    'F:maj', 'F:maj', 'F:maj', 'F:maj',
    'G:maj', 'G:maj', 'G:maj', 'G:maj',
    'A:min', 'A:min', 'A:min', 'A:min',
  ],
  barsPerChord: 1,
  locked: false,
};

const defaultProps: ChordProgressionBarProps = {
  progression: defaultProgression,
  onRefreshKey: jest.fn(),
  onRefreshChords: jest.fn(),
  onChordChange: jest.fn(),
};

describe('ChordProgressionBar — chord picker', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('with the keyboard: a beat is a button that says what it holds, and has the focus again after a choice or Escape', () => {
    const onChordChange = jest.fn();
    render(<ChordProgressionBar {...defaultProps} onChordChange={onChordChange} />);
    const beat = screen.getByRole('button', { name: /^Bar 2, beat 3: [A-G]/ });
    beat.focus();
    fireEvent.click(beat);
    expect(beat.getAttribute('aria-expanded')).toBe('true');
    screen.getByTestId('chord-option-F:maj').focus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByTestId('chord-picker-1')).toBeNull();
    expect(document.activeElement).toBe(beat);
    expect(onChordChange).not.toHaveBeenCalled();

    fireEvent.click(beat);
    screen.getByTestId('chord-option-F:maj').focus();
    fireEvent.click(screen.getByTestId('chord-option-F:maj'));
    expect(onChordChange).toHaveBeenCalledWith(1, 'F:maj', [2, 3]);
    expect(document.activeElement).toBe(beat);
  });

  it('a beat that cannot be changed is no button', () => {
    render(<ChordProgressionBar {...defaultProps} progression={{ ...defaultProgression, locked: true }} />);
    expect(screen.queryByRole('button', { name: /^Bar 1, beat 1/ })).toBeNull();
    expect(screen.getByTestId('chord-beat-0-0').textContent).toMatch(/^[A-G]/);
  });

  it('opens a picker with 7 diatonic chords when a beat cell is clicked', () => {
    render(<ChordProgressionBar {...defaultProps} />);

    fireEvent.click(screen.getByTestId('chord-beat-0-0'));

    expect(screen.getByTestId('chord-picker-0')).toBeTruthy();

    // Should have 7 chord option buttons
    expect(screen.getByTestId('chord-option-C:maj')).toBeTruthy();
    expect(screen.getByTestId('chord-option-D:min')).toBeTruthy();
    expect(screen.getByTestId('chord-option-E:min')).toBeTruthy();
    expect(screen.getByTestId('chord-option-F:maj')).toBeTruthy();
    expect(screen.getByTestId('chord-option-G:maj')).toBeTruthy();
    expect(screen.getByTestId('chord-option-A:min')).toBeTruthy();
    expect(screen.getByTestId('chord-option-B:dim')).toBeTruthy();
  });

  it('offers the chords of a minor key, with its major V, and marks the current chord whatever its spelling', () => {
    const progression = { ...defaultProgression, key: { tonic: 'C', mode: 'minor' as const }, chords: defaultProgression.chords.map(() => 'D#:maj') };
    render(<ChordProgressionBar {...defaultProps} progression={progression} />);
    fireEvent.click(screen.getByTestId('chord-beat-0-0'));
    const offered = screen.getAllByTestId(/^chord-option-/).map((b) => b.textContent);
    expect(offered).toEqual(['C:min', 'D:dim', 'Eb:maj', 'F:min', 'G:min', 'G:maj', 'Ab:maj', 'Bb:maj']);
    expect(screen.getByTestId('chord-option-Eb:maj').className).toContain('bg-sas-accent');
    expect(screen.getByTestId('chord-option-G:maj').className).not.toContain('font-semibold');
  });

  it('calls onChordChange with correct barIndex and chord when a chord is selected', () => {
    const onChordChange = jest.fn();
    render(<ChordProgressionBar {...defaultProps} onChordChange={onChordChange} />);

    // Open picker for bar 1
    fireEvent.click(screen.getByTestId('chord-beat-1-0'));

    // Select D:min
    fireEvent.click(screen.getByTestId('chord-option-D:min'));

    // Editing is per beat: clicking beat cell 0 scopes the change to [0, 1).
    expect(onChordChange).toHaveBeenCalledWith(1, 'D:min', [0, 1]);
  });

  it('closes the picker after selecting a chord', () => {
    render(<ChordProgressionBar {...defaultProps} />);

    fireEvent.click(screen.getByTestId('chord-beat-0-0'));
    expect(screen.getByTestId('chord-picker-0')).toBeTruthy();

    fireEvent.click(screen.getByTestId('chord-option-F:maj'));

    expect(screen.queryByTestId('chord-picker-0')).toBeNull();
  });

  it('does not open picker when progression is locked', () => {
    const lockedProgression = { ...defaultProgression, locked: true };
    render(<ChordProgressionBar {...defaultProps} progression={lockedProgression} />);

    fireEvent.click(screen.getByTestId('chord-beat-0-0'));

    expect(screen.queryByTestId('chord-picker-0')).toBeNull();
  });

  it('does not open picker when isGenerating is true', () => {
    render(<ChordProgressionBar {...defaultProps} isGenerating={true} />);

    fireEvent.click(screen.getByTestId('chord-beat-0-0'));

    expect(screen.queryByTestId('chord-picker-0')).toBeNull();
  });

  it('does not open picker when onChordChange is not provided', () => {
    render(<ChordProgressionBar {...defaultProps} onChordChange={undefined} />);

    fireEvent.click(screen.getByTestId('chord-beat-0-0'));

    expect(screen.queryByTestId('chord-picker-0')).toBeNull();
  });

  it('highlights the currently selected chord in the picker', () => {
    render(<ChordProgressionBar {...defaultProps} />);

    // Bar 0 has C:maj
    fireEvent.click(screen.getByTestId('chord-beat-0-0'));

    const currentChordBtn = screen.getByTestId('chord-option-C:maj');
    expect(currentChordBtn.className).toContain('bg-sas-accent');
    expect(currentChordBtn.className).toContain('font-semibold');

    // Other chords should not have accent background
    const otherChordBtn = screen.getByTestId('chord-option-D:min');
    expect(otherChordBtn.className).not.toContain('bg-sas-accent');
  });

  it('toggles picker closed when clicking the same beat cell again', () => {
    render(<ChordProgressionBar {...defaultProps} />);

    fireEvent.click(screen.getByTestId('chord-beat-0-0'));
    expect(screen.getByTestId('chord-picker-0')).toBeTruthy();

    fireEvent.click(screen.getByTestId('chord-beat-0-0'));
    expect(screen.queryByTestId('chord-picker-0')).toBeNull();
  });

  it('switches picker to a different bar when clicking a beat in another bar', () => {
    render(<ChordProgressionBar {...defaultProps} />);

    fireEvent.click(screen.getByTestId('chord-beat-0-0'));
    expect(screen.getByTestId('chord-picker-0')).toBeTruthy();

    fireEvent.click(screen.getByTestId('chord-beat-2-0'));
    expect(screen.queryByTestId('chord-picker-0')).toBeNull();
    expect(screen.getByTestId('chord-picker-2')).toBeTruthy();
  });

  it('closes picker on click-outside', () => {
    render(
      <div>
        <div data-testid="outside-area">Outside</div>
        <ChordProgressionBar {...defaultProps} />
      </div>
    );

    fireEvent.click(screen.getByTestId('chord-beat-0-0'));
    expect(screen.getByTestId('chord-picker-0')).toBeTruthy();

    // Click outside
    fireEvent.mouseDown(screen.getByTestId('outside-area'));
    expect(screen.queryByTestId('chord-picker-0')).toBeNull();
  });
});

describe('ChordProgressionBar — variable bar count grid', () => {
  // 8 chords (2 bars × 4 beats), 16 chords (4 bars), 32 chords (8 bars), 64 chords (16 bars)
  const buildChords = (bars: number): string[] => {
    const palette = ['C:maj', 'F:maj', 'G:maj', 'A:min', 'D:min', 'E:min', 'C:maj', 'F:maj'];
    const result: string[] = [];
    for (let bar = 0; bar < bars; bar++) {
      const chord = palette[bar % palette.length];
      for (let beat = 0; beat < 4; beat++) result.push(chord);
    }
    return result;
  };

  it('defaults to 4 rows when the bars prop is omitted', () => {
    render(<ChordProgressionBar {...defaultProps} />);
    expect(screen.getAllByTestId(/^chord-bar-\d+$/)).toHaveLength(4);
  });

  it('renders exactly 2 rows when bars=2', () => {
    const progression = { ...defaultProgression, chords: buildChords(2) };
    render(<ChordProgressionBar {...defaultProps} progression={progression} bars={2} />);
    const rows = screen.getAllByTestId(/^chord-bar-\d+$/);
    expect(rows).toHaveLength(2);
    expect(screen.getByTestId('chord-bar-0')).toBeTruthy();
    expect(screen.getByTestId('chord-bar-1')).toBeTruthy();
    expect(screen.queryByTestId('chord-bar-2')).toBeNull();
    expect(screen.queryByTestId('chord-bar-3')).toBeNull();
  });

  it('renders exactly 4 rows when bars=4', () => {
    const progression = { ...defaultProgression, chords: buildChords(4) };
    render(<ChordProgressionBar {...defaultProps} progression={progression} bars={4} />);
    expect(screen.getAllByTestId(/^chord-bar-\d+$/)).toHaveLength(4);
    expect(screen.queryByTestId('chord-bar-4')).toBeNull();
  });

  it('renders exactly 8 rows when bars=8', () => {
    const progression = { ...defaultProgression, chords: buildChords(8) };
    render(<ChordProgressionBar {...defaultProps} progression={progression} bars={8} />);
    const rows = screen.getAllByTestId(/^chord-bar-\d+$/);
    expect(rows).toHaveLength(8);
    expect(screen.getByTestId('chord-bar-7')).toBeTruthy();
    expect(screen.queryByTestId('chord-bar-8')).toBeNull();
  });

  it('renders exactly 16 rows when bars=16', () => {
    const progression = { ...defaultProgression, chords: buildChords(16) };
    render(<ChordProgressionBar {...defaultProps} progression={progression} bars={16} />);
    const rows = screen.getAllByTestId(/^chord-bar-\d+$/);
    expect(rows).toHaveLength(16);
    expect(screen.getByTestId('chord-bar-15')).toBeTruthy();
    expect(screen.queryByTestId('chord-bar-16')).toBeNull();
  });

  it('renders rows for the full progression even when the bars prop is stale', () => {
    // Regression for the "prompt bar count ignored" display bug: an 8-bar
    // progression (32 beats) must show 8 rows even if `bars` momentarily lags at
    // 4 (renderer state desync right after a bar-length regen). Row count is
    // max(bars, chords/4), so the panel never truncates a longer progression.
    const progression = { ...defaultProgression, chords: buildChords(8) }; // 32 beats = 8 bars
    render(<ChordProgressionBar {...defaultProps} progression={progression} bars={4} />);
    const rows = screen.getAllByTestId(/^chord-bar-\d+$/);
    expect(rows).toHaveLength(8);
    expect(screen.getByTestId('chord-bar-7')).toBeTruthy();
  });

  it('renders empty placeholder beats when chord array is short for the bar count', () => {
    // Only 4 chords (bar 0 worth) but bars=4 — bars 1..3 should still render with placeholder slots
    const progression = { ...defaultProgression, chords: ['C:maj', 'C:maj', 'C:maj', 'C:maj'] };
    render(<ChordProgressionBar {...defaultProps} progression={progression} bars={4} />);
    expect(screen.getAllByTestId(/^chord-bar-\d+$/)).toHaveLength(4);
  });
});

describe('ChordProgressionBar — bars readout (read-only mirror)', () => {
  it('shows the actual scene length, not a hardcoded 4', () => {
    // Regression: the "Bars" readout used to be a disabled <select> stuck at "4",
    // so a 16-bar scene's contract panel claimed "4 bars". It must mirror `bars`.
    // (The readout only renders when tempo is provided.)
    render(<ChordProgressionBar {...defaultProps} bars={16} tempo={120} />);
    expect(screen.getByTestId('contract-bars-display').textContent).toBe('16');
  });

  it('reflects each supported length', () => {
    for (const n of [2, 4, 8] as const) {
      const { unmount } = render(<ChordProgressionBar {...defaultProps} bars={n} tempo={120} />);
      expect(screen.getByTestId('contract-bars-display').textContent).toBe(String(n));
      unmount();
    }
  });
});

describe('ChordProgressionBar — live playback highlight', () => {
  const playingAttr = (barIndex: number): string | null =>
    screen.getByTestId(`chord-bar-${barIndex}`).getAttribute('data-bar-playing');

  it('highlights the bar named by livePlaybackBarIndex', () => {
    render(<ChordProgressionBar {...defaultProps} livePlaybackBarIndex={2} />);
    expect(playingAttr(2)).toBe('true');
    expect(playingAttr(0)).toBeNull();
    expect(playingAttr(1)).toBeNull();
    expect(playingAttr(3)).toBeNull();
  });

  it('highlights no bar when livePlaybackBarIndex is null', () => {
    render(<ChordProgressionBar {...defaultProps} livePlaybackBarIndex={null} />);
    for (let i = 0; i < 4; i++) expect(playingAttr(i)).toBeNull();
  });

  it('highlights no bar when livePlaybackBarIndex is omitted (default)', () => {
    render(<ChordProgressionBar {...defaultProps} />);
    for (let i = 0; i < 4; i++) expect(playingAttr(i)).toBeNull();
  });

  it('moves the highlight as the live bar advances', () => {
    const { rerender } = render(
      <ChordProgressionBar {...defaultProps} livePlaybackBarIndex={0} />,
    );
    expect(playingAttr(0)).toBe('true');
    rerender(<ChordProgressionBar {...defaultProps} livePlaybackBarIndex={1} />);
    expect(playingAttr(0)).toBeNull();
    expect(playingAttr(1)).toBe('true');
  });
});

describe('BPM draft ownership', () => {
  const edit = (): HTMLElement => {
    fireEvent.click(screen.getByTitle('Click to edit BPM'));
    const input = screen.getByRole('spinbutton');
    fireEvent.change(input, { target: { value: '127' } });
    return input;
  };

  it.each(['B:1', 'A:2'])('discards the previous draft when opening %s at the same tempo', owner => {
    const old = jest.fn();
    const next = jest.fn();
    const view = render(<ChordProgressionBar {...defaultProps} tempo={120} tempoOwner="A:1" canEditTempo onTempoChange={old} />);
    const input = edit();
    view.rerender(<ChordProgressionBar {...defaultProps} tempo={120} tempoOwner={owner} canEditTempo onTempoChange={next} />);
    fireEvent.blur(input);
    expect(next).not.toHaveBeenCalled();
    expect(old).not.toHaveBeenCalled();
    expect(screen.queryByRole('spinbutton')).toBeNull();
  });

  it('keeps the draft on ordinary renders and submits only once across Enter and blur', () => {
    const send = jest.fn(() => new Promise<void>(() => {}));
    const bar = <ChordProgressionBar {...defaultProps} tempo={120} tempoOwner="A:1" canEditTempo onTempoChange={send} />;
    const view = render(bar);
    const input = edit();
    view.rerender(React.cloneElement(bar, { genre: 'rock' }));
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(send.mock.calls).toEqual([[127]]);
  });

  it.each([
    ['BPM is locked with 2 scenes', 'BPM is locked with 2 scenes'],
    [undefined, 'Delete audio tracks to change BPM'],
  ])('a held tempo opens no field and says why (%s)', (tempoHeldBy, words) => {
    const warning = jest.fn();
    Object.assign(window, { toast: { warning } });
    render(<ChordProgressionBar {...defaultProps} tempo={90} onTempoChange={jest.fn()} canEditTempo={false} tempoHeldBy={tempoHeldBy} />);
    fireEvent.click(screen.getByRole('button', { name: /^90/ }));
    expect(warning).toHaveBeenCalledWith('BPM Locked', words);
    expect(screen.queryByLabelText('Tempo in BPM')).toBeNull();
  });
});
