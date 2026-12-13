/**
 * Track-delete confirmation guard (SDK TrackRow). The bare "x" button used to
 * delete a track on a single click — two were lost to accidental clicks. The
 * delete now routes through a ConfirmDialog: onDelete fires ONLY after the user
 * confirms. This guard lives in the shared SDK TrackRow, so it covers the drum,
 * instrument, synth, and loops panels at once. sas-app consumes the built SDK
 * via the @signalsandsorcery/plugin-sdk file: dep, so this exercises the
 * shipped dist exactly as those panels do.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import {
  TrackRow,
  type SDKTrackRowProps,
} from '@signalsandsorcery/plugin-sdk';

function baseProps(overrides: Partial<SDKTrackRowProps> = {}): SDKTrackRowProps {
  return {
    track: { id: 't1', name: 'Bass', role: 'bass' },
    runtimeState: { muted: false, solo: false, volume: 0.75, pan: 0 },
    drawerOpen: false,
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

describe('TrackRow delete confirmation', () => {
  it('does not show the confirm dialog until the delete button is clicked', () => {
    render(<TrackRow {...baseProps()} />);
    expect(screen.queryByTestId('track-delete-confirm-overlay')).toBeNull();
  });

  it('clicking "x" opens a confirm dialog WITHOUT deleting yet', () => {
    const onDelete = jest.fn();
    render(<TrackRow {...baseProps({ onDelete })} />);

    fireEvent.click(screen.getByTestId('sdk-delete-button'));

    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByTestId('track-delete-confirm-modal')).toBeTruthy();
    // The track being deleted is named in the prompt.
    expect(screen.getByTestId('track-delete-confirm-message').textContent).toContain('Bass');
  });

  it('confirming deletes exactly once', () => {
    const onDelete = jest.fn();
    render(<TrackRow {...baseProps({ onDelete })} />);

    fireEvent.click(screen.getByTestId('sdk-delete-button'));
    fireEvent.click(screen.getByTestId('track-delete-confirm-confirm'));

    expect(onDelete).toHaveBeenCalledTimes(1);
    // Dialog closes after confirming.
    expect(screen.queryByTestId('track-delete-confirm-overlay')).toBeNull();
  });

  it('cancelling does NOT delete and closes the dialog', () => {
    const onDelete = jest.fn();
    render(<TrackRow {...baseProps({ onDelete })} />);

    fireEvent.click(screen.getByTestId('sdk-delete-button'));
    fireEvent.click(screen.getByTestId('track-delete-confirm-cancel'));

    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByTestId('track-delete-confirm-overlay')).toBeNull();
  });

  it('Escape cancels without deleting', () => {
    const onDelete = jest.fn();
    render(<TrackRow {...baseProps({ onDelete })} />);

    fireEvent.click(screen.getByTestId('sdk-delete-button'));
    fireEvent.keyDown(document.body, { key: 'Escape' });

    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByTestId('track-delete-confirm-overlay')).toBeNull();
  });

  it('falls back to "This track" when the track has no name', () => {
    render(<TrackRow {...baseProps({ track: { id: 't2', name: '' } })} />);
    fireEvent.click(screen.getByTestId('sdk-delete-button'));
    expect(screen.getByTestId('track-delete-confirm-message').textContent).toContain('This track');
  });
});
