/**
 * Regenerate-over-existing-MIDI guard (SDK 2.69.0).
 *
 * "Create" is the same button before and after a track has MIDI: the first
 * press composes, every later press REPLACES the pattern (and any piano-roll
 * edits) with a fresh LLM take, with no undo. The second case now confirms
 * first; the first case must stay a single click.
 *
 * The guard lives in the shared SDK — `useRegenerateGuard`, consumed by
 * TrackRow (covers synth / drum / instrument / livecode / voice rows) and by
 * the voice-group panels' own group-header Generate button, which drives the
 * anchor track directly and never passes through TrackRow. sas-app consumes
 * the built SDK via the @signalsandsorcery/plugin-sdk file: dep, so this
 * exercises the shipped dist exactly as those panels do.
 */
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  TrackRow,
  useRegenerateGuard,
  type SDKTrackRowProps,
} from '@signalsandsorcery/plugin-sdk';

function baseProps(overrides: Partial<SDKTrackRowProps> = {}): SDKTrackRowProps {
  return {
    track: { id: 't1', name: 'Lead', role: 'leads' },
    prompt: 'plucky arp',
    runtimeState: { muted: false, solo: false, volume: 0.75, pan: 0 },
    drawerOpen: false,
    drawerTab: 'fx',
    isGenerating: false,
    isAuthenticated: true,
    hasMidi: true,
    onGenerate: jest.fn(),
    onPromptChange: jest.fn(),
    onMuteToggle: jest.fn(),
    onSoloToggle: jest.fn(),
    onVolumeChange: jest.fn(),
    onPanChange: jest.fn(),
    ...overrides,
  } as SDKTrackRowProps;
}

describe('TrackRow regenerate confirmation', () => {
  it('generates immediately when the track has no MIDI yet (nothing to lose)', () => {
    const onGenerate = jest.fn();
    render(<TrackRow {...baseProps({ hasMidi: false, onGenerate })} />);

    fireEvent.click(screen.getByTestId('sdk-generate-button'));

    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('track-regenerate-confirm-overlay')).toBeNull();
  });

  it('clicking Create over existing MIDI warns WITHOUT generating yet', () => {
    const onGenerate = jest.fn();
    render(<TrackRow {...baseProps({ onGenerate })} />);

    fireEvent.click(screen.getByTestId('sdk-generate-button'));

    expect(onGenerate).not.toHaveBeenCalled();
    expect(screen.getByTestId('track-regenerate-confirm-modal')).toBeTruthy();
    // The warning names the track and what is lost.
    const message = screen.getByTestId('track-regenerate-confirm-message').textContent ?? '';
    expect(message).toContain('Lead');
    expect(message).toContain('piano-roll edits');
  });

  it('confirming generates exactly once and closes the dialog', () => {
    const onGenerate = jest.fn();
    render(<TrackRow {...baseProps({ onGenerate })} />);

    fireEvent.click(screen.getByTestId('sdk-generate-button'));
    fireEvent.click(screen.getByTestId('track-regenerate-confirm-confirm'));

    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('track-regenerate-confirm-overlay')).toBeNull();
  });

  it('cancelling keeps the existing MIDI', () => {
    const onGenerate = jest.fn();
    render(<TrackRow {...baseProps({ onGenerate })} />);

    fireEvent.click(screen.getByTestId('sdk-generate-button'));
    fireEvent.click(screen.getByTestId('track-regenerate-confirm-cancel'));

    expect(onGenerate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('track-regenerate-confirm-overlay')).toBeNull();
  });

  it('Escape cancels without generating', () => {
    const onGenerate = jest.fn();
    render(<TrackRow {...baseProps({ onGenerate })} />);

    fireEvent.click(screen.getByTestId('sdk-generate-button'));
    fireEvent.keyDown(document.body, { key: 'Escape' });

    expect(onGenerate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('track-regenerate-confirm-overlay')).toBeNull();
  });

  it('Enter in the prompt goes through the same guard', () => {
    const onGenerate = jest.fn();
    render(<TrackRow {...baseProps({ onGenerate })} />);

    fireEvent.keyDown(screen.getByTestId('sdk-prompt-input'), { key: 'Enter' });

    expect(onGenerate).not.toHaveBeenCalled();
    expect(screen.getByTestId('track-regenerate-confirm-modal')).toBeTruthy();

    fireEvent.click(screen.getByTestId('track-regenerate-confirm-confirm'));
    expect(onGenerate).toHaveBeenCalledTimes(1);
  });

  it('Enter still generates on one press before any MIDI exists', () => {
    const onGenerate = jest.fn();
    render(<TrackRow {...baseProps({ hasMidi: false, onGenerate })} />);

    fireEvent.keyDown(screen.getByTestId('sdk-prompt-input'), { key: 'Enter' });

    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('track-regenerate-confirm-overlay')).toBeNull();
  });

  it('the delete guard is unaffected — its own dialog still gates deletion', () => {
    const onDelete = jest.fn();
    render(<TrackRow {...baseProps({ onDelete })} />);

    fireEvent.click(screen.getByTestId('sdk-delete-button'));

    expect(screen.getByTestId('track-delete-confirm-modal')).toBeTruthy();
    expect(screen.queryByTestId('track-regenerate-confirm-overlay')).toBeNull();
  });
});

/**
 * The voice-group panels (bass / arp / ensemble / pad) call the hook directly
 * from their group header, because that Generate button drives the anchor
 * track and never renders a TrackRow. This harness mirrors that call shape.
 */
function GroupHeaderHarness({
  hasMidi,
  onGenerate,
}: {
  hasMidi: boolean;
  onGenerate: () => void;
}): React.ReactElement {
  const regenerate = useRegenerateGuard({
    hasMidi,
    onGenerate,
    subject: 'The bassline',
    detail: 'All 3 voices are re-partitioned from the new line.',
    testIdPrefix: 'group-regenerate-confirm',
  });
  return (
    <div>
      <button data-testid="group-generate" onClick={regenerate.request}>
        Generate
      </button>
      {regenerate.dialog}
    </div>
  );
}

describe('useRegenerateGuard (group-header usage)', () => {
  it('warns with the family subject and the voice count before regenerating', () => {
    const onGenerate = jest.fn();
    render(<GroupHeaderHarness hasMidi onGenerate={onGenerate} />);

    fireEvent.click(screen.getByTestId('group-generate'));

    expect(onGenerate).not.toHaveBeenCalled();
    const message = screen.getByTestId('group-regenerate-confirm-message').textContent ?? '';
    expect(message).toContain('The bassline');
    expect(message).toContain('All 3 voices are re-partitioned');

    fireEvent.click(screen.getByTestId('group-regenerate-confirm-confirm'));
    expect(onGenerate).toHaveBeenCalledTimes(1);
  });

  it('is inert on a group that has never generated', () => {
    const onGenerate = jest.fn();
    render(<GroupHeaderHarness hasMidi={false} onGenerate={onGenerate} />);

    fireEvent.click(screen.getByTestId('group-generate'));

    expect(onGenerate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('group-regenerate-confirm-overlay')).toBeNull();
  });
});
