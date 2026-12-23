import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import { ChordProgressionBar } from '../ChordProgressionBar';
import { generateContractPromptViaGateway } from '../../services/browserContractPrompt';

describe('ChordProgressionBar — browser mode offline contract & shuffle/BPM smoke', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders 140 BPM C minor dubstep progression from offline contract and handles key/chord shuffle + BPM edit with zero console errors', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const noTokenGateway = async () => ({
      success: false,
      errorCategory: 'no_token',
      error: 'Not authenticated',
    });

    const initial = await generateContractPromptViaGateway(
      { prompt: 'dark dubstep 140 bpm', allowOfflineFallback: true },
      noTokenGateway,
    );
    expect(initial.success).toBe(true);
    if (!initial.success || !initial.parameters || !initial.chords) {
      throw new Error('Expected an initial offline contract with parameters and chords');
    }

    expect(initial.usedDefaults).toBe(true);
    expect(initial.parameters.bpm).toBe(140);
    expect(initial.parameters.key).toEqual({ tonic: 'C', mode: 'minor' });
    expect(initial.parameters.genre).toBe('dubstep');

    const onRefreshKey = jest.fn(async () => {
      const res = await generateContractPromptViaGateway(
        { prompt: 'dubstep', bars: 4, barsAuthority: 'caller', allowOfflineFallback: true },
        noTokenGateway,
      );
      expect(res.success).toBe(true);
      if (!res.success || !res.chords) throw new Error('Expected refreshed key chords');
      expect(res.chords).toHaveLength(16);
    });

    const onRefreshChords = jest.fn(async () => {
      const res = await generateContractPromptViaGateway(
        { prompt: 'dubstep in C minor', bars: 4, barsAuthority: 'caller', allowOfflineFallback: true },
        noTokenGateway,
      );
      expect(res.success).toBe(true);
      if (!res.success || !res.parameters || !res.chords) {
        throw new Error('Expected refreshed chord parameters and chords');
      }
      expect(res.parameters.key).toEqual({ tonic: 'C', mode: 'minor' });
      expect(res.chords).toHaveLength(16);
    });

    const onTempoChange = jest.fn(async (_bpm: number) => {});

    render(
      <ChordProgressionBar
        bars={4}
        timeSignature="4/4"
        progression={{
          key: initial.parameters.key,
          chords: initial.chords,
          barsPerChord: 1,
          locked: false,
        }}
        tempo={initial.parameters.bpm}
        canEditTempo
        genre={initial.parameters.genre}
        onRefreshKey={onRefreshKey}
        onRefreshChords={onRefreshChords}
        onTempoChange={onTempoChange}
      />,
    );

    expect(screen.getByText('C minor')).toBeTruthy();
    const bpmDisplay = screen.getByTestId('bpm-display');
    expect(bpmDisplay.getAttribute('data-bpm')).toBe('140');
    expect(screen.getByText('140')).toBeTruthy();
    expect((screen.getByTestId('genre-input') as HTMLInputElement).value).toBe('dubstep');

    const chordDisplay = screen.getByTestId('chord-display').textContent ?? '';
    expect(chordDisplay).toContain('C:min');
    expect(chordDisplay).toContain('Ab:maj');
    expect(chordDisplay).toContain('Eb:maj');
    expect(chordDisplay).toContain('Bb:maj');

    fireEvent.click(screen.getByTestId('key-shuffle-button'));
    fireEvent.click(screen.getByTestId('chord-shuffle-button'));

    await waitFor(() => {
      expect(onRefreshKey).toHaveBeenCalledTimes(1);
      expect(onRefreshChords).toHaveBeenCalledTimes(1);
    });

    // Inline BPM edit: 140 -> 128
    fireEvent.click(screen.getByTitle('Click to edit BPM'));
    const bpmInput = screen.getByDisplayValue('140');
    fireEvent.change(bpmInput, { target: { value: '128' } });
    fireEvent.keyDown(bpmInput, { key: 'Enter' });

    await waitFor(() => {
      expect(onTempoChange).toHaveBeenCalledWith(128);
    });

    expect(errSpy).not.toHaveBeenCalled();
  });
});
