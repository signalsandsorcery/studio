/**
 * @jest-environment jsdom
 */
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TrackRow } from '../../../../../sas-plugin-sdk/src/components/TrackRow';
import type { PluginMidiNote } from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

describe('Mobile Web Lab Synth TrackRow controls', () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    window.matchMedia = jest.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 639px'),
      media: query,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    }));
  });

  afterEach(() => {
    window.matchMedia = originalMatchMedia;
  });

  it('disables Create immediately with a progress spinner while generating or waiting', () => {
    const onGenerate = jest.fn();
    const { rerender } = render(
      <TrackRow
        track={{ id: 'synth-1', name: 'Synth 1', role: 'bass' }}
        prompt="deep sub bass"
        isAuthenticated={true}
        isGenerating={true}
        runtimeState={{ muted: false, solo: false, volume: 0.75, pan: 0 }}
        drawerOpen={false}
        drawerTab="fx"
        onPromptChange={jest.fn()}
        onGenerate={onGenerate}
        onStopGenerating={jest.fn()}
        onMuteToggle={jest.fn()}
        onSoloToggle={jest.fn()}
        onVolumeChange={jest.fn()}
        onPanChange={jest.fn()}
      />,
    );

    const createBtn = screen.getByTestId('sdk-generate-button') as HTMLButtonElement;
    expect(createBtn.disabled).toBe(true);
    expect(createBtn.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByTestId('sdk-create-progress-icon')).toBeTruthy();

    // Cross-panel wait state also disables Create and shows the progress spinner
    rerender(
      <TrackRow
        track={{ id: 'synth-1', name: 'Synth 1', role: 'bass' }}
        prompt="deep sub bass"
        isAuthenticated={true}
        isGenerating={false}
        createWaits={true}
        runtimeState={{ muted: false, solo: false, volume: 0.75, pan: 0 }}
        drawerOpen={false}
        drawerTab="fx"
        onPromptChange={jest.fn()}
        onGenerate={onGenerate}
        onMuteToggle={jest.fn()}
        onSoloToggle={jest.fn()}
        onVolumeChange={jest.fn()}
        onPanChange={jest.fn()}
      />,
    );

    const waitingBtn = screen.getByTestId('sdk-generate-button') as HTMLButtonElement;
    expect(waitingBtn.disabled).toBe(true);
    expect(screen.getByTestId('sdk-create-progress-icon')).toBeTruthy();
  });

  it('folds a part that was made, also when its notes come after the end; one that failed stays open', () => {
    const row = (now: { hasMidi: boolean; isGenerating: boolean; error?: string }): React.ReactElement => (
      <TrackRow
        track={{ id: 'synth-1', name: 'Synth 1', role: 'bass' }}
        prompt="deep sub bass"
        isAuthenticated={true}
        {...now}
        runtimeState={{ muted: false, solo: false, volume: 0.75, pan: 0 }}
        drawerOpen={false}
        drawerTab="fx"
        onPromptChange={jest.fn()}
        onGenerate={jest.fn()}
        onMuteToggle={jest.fn()}
        onSoloToggle={jest.fn()}
        onVolumeChange={jest.fn()}
        onPanChange={jest.fn()}
      />
    );
    const card = (): string | undefined => screen.getByTestId('sdk-track-row').dataset.mobileCard;
    const { rerender } = render(row({ hasMidi: false, isGenerating: true }));
    rerender(row({ hasMidi: false, isGenerating: false, error: 'It failed' }));
    rerender(row({ hasMidi: true, isGenerating: false }));
    expect(card()).toBe('focused');
    rerender(row({ hasMidi: false, isGenerating: true }));
    rerender(row({ hasMidi: false, isGenerating: false }));
    expect(card()).toBe('focused');
    rerender(row({ hasMidi: true, isGenerating: false }));
    expect(card()).toBe('compact');
  });

  it('renders 50/50 Panning + Octave (-1/+1) bar under Volume on mobile Synth tracks and shifts ±12 semitones losslessly', async () => {
    const onPanChange = jest.fn();
    const onNotesChange = jest.fn();
    const baseNotes: PluginMidiNote[] = [
      { pitch: 48, startBeat: 0, durationBeats: 1, velocity: 100, channel: 0 },
      { pitch: 55, startBeat: 1, durationBeats: 1, velocity: 100, channel: 0 },
    ];

    render(
      <TrackRow
        track={{ id: 'synth-1', name: 'Synth 1', role: 'bass' }}
        prompt="deep sub bass"
        isAuthenticated={true}
        hasMidi={true}
        isGenerating={false}
        accentColor="#A78BFA"
        runtimeState={{ muted: false, solo: false, volume: 0.75, pan: -0.4 }}
        drawerOpen={false}
        drawerTab="fx"
        editNotes={baseNotes}
        onNotesChange={onNotesChange}
        onPromptChange={jest.fn()}
        onGenerate={jest.fn()}
        onMuteToggle={jest.fn()}
        onSoloToggle={jest.fn()}
        onVolumeChange={jest.fn()}
        onPanChange={onPanChange}
      />,
    );

    // Focus the generated mobile track strip so Sound & Mix controls render
    fireEvent.click(screen.getByTestId('sdk-mobile-expand-track'));

    expect(screen.getByTestId('sdk-mobile-pan-octave-bar')).toBeTruthy();
    expect(screen.getByTestId('sdk-mobile-pan-row')).toBeTruthy();
    expect(screen.getByTestId('sdk-mobile-octave-row')).toBeTruthy();
    expect(screen.getByTestId('sdk-mobile-pan-readout').textContent).toBe('L40');

    // Tap readout resets pan to center (0)
    fireEvent.click(screen.getByTestId('sdk-mobile-pan-readout'));
    expect(onPanChange).toHaveBeenCalledWith(0);

    // Octave Up (+12)
    fireEvent.click(screen.getByTestId('sdk-octave-up-button'));
    await waitFor(() => {
      expect(onNotesChange).toHaveBeenCalledWith([
        expect.objectContaining({ pitch: 60 }),
        expect.objectContaining({ pitch: 67 }),
      ]);
    });

    // Octave Down (-12)
    onNotesChange.mockClear();
    fireEvent.click(screen.getByTestId('sdk-octave-down-button'));
    await waitFor(() => {
      expect(onNotesChange).toHaveBeenCalledWith([
        expect.objectContaining({ pitch: 36 }),
        expect.objectContaining({ pitch: 43 }),
      ]);
    });
  });
});
