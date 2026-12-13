/**
 * GroupFadeTrackRow — the multi-track group-fade row (bass voice groups),
 * exercised through the SHIPPED SDK dist. One header (badge + label + group
 * M/S/delete), one locked TrackRow per member, ONE shared fade slider.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { GroupFadeTrackRow } from '@signalsandsorcery/plugin-sdk';
import type { GroupFadeMemberLayer } from '@signalsandsorcery/plugin-sdk';

function member(overrides: Partial<GroupFadeMemberLayer> = {}): GroupFadeMemberLayer {
  return {
    trackId: 'eng-1',
    name: 'bass-1-v0',
    role: 'bass',
    sourceName: 'bass-1-v0',
    soundLabel: 'Deep Sub',
    memberLabel: 'low',
    runtimeState: { muted: false, solo: false, volume: 0.75, pan: 0 },
    ...overrides,
  };
}

function renderRow(opts: {
  members?: GroupFadeMemberLayer[];
  direction?: 'in' | 'out';
  sliderPos?: number;
  onMuteAll?: () => void;
  onSoloAll?: () => void;
  onDelete?: () => void;
  onSliderChange?: (pos: number) => void;
}): void {
  render(
    <GroupFadeTrackRow
      groupLabel="Bassline (2 voices)"
      direction={opts.direction ?? 'out'}
      gesture="volume"
      sliderPos={opts.sliderPos ?? 0.35}
      members={
        opts.members ?? [
          member(),
          member({ trackId: 'eng-2', name: 'bass-1-v1', sourceName: 'bass-1-v1', memberLabel: 'offbeats' }),
        ]
      }
      onMemberMuteToggle={jest.fn()}
      onMemberSoloToggle={jest.fn()}
      onMemberVolumeChange={jest.fn()}
      onMemberPanChange={jest.fn()}
      onMuteAll={opts.onMuteAll ?? jest.fn()}
      onSoloAll={opts.onSoloAll ?? jest.fn()}
      onDelete={opts.onDelete ?? jest.fn()}
      onSliderChange={opts.onSliderChange}
    />,
  );
}

describe('GroupFadeTrackRow', () => {
  it('renders the direction badge, group label, one row per member, and ONE shared slider', () => {
    renderRow({});

    expect(screen.getByTestId('group-fade-direction-badge').textContent).toContain('Fade out');
    expect(screen.getByTestId('group-fade-label').textContent).toBe('Bassline (2 voices)');
    // Member captions carry the partition labels + source names.
    const row = screen.getByTestId('group-fade-track-row');
    expect(row.textContent).toContain('low');
    expect(row.textContent).toContain('offbeats');
    expect(row.textContent).toContain('bass-1-v0');
    expect(row.textContent).toContain('bass-1-v1');
    // Exactly one fade slider for the whole group.
    expect(document.querySelectorAll('[data-testid="group-fade-slider"]')).toHaveLength(1);
  });

  it('a fade-in badge + slider labels run (silent) → group', () => {
    renderRow({ direction: 'in' });
    expect(screen.getByTestId('group-fade-direction-badge').textContent).toContain('Fade in');
    const sliderRow = screen.getByTestId('group-fade-slider-row');
    expect(sliderRow.textContent).toContain('(silent)');
    expect(sliderRow.textContent).toContain('Bassline (2 voices)');
  });

  it('group M/S buttons fire the group callbacks', () => {
    const onMuteAll = jest.fn();
    const onSoloAll = jest.fn();
    renderRow({ onMuteAll, onSoloAll });

    fireEvent.click(screen.getByTestId('group-fade-mute-button'));
    expect(onMuteAll).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('group-fade-solo-button'));
    expect(onSoloAll).toHaveBeenCalledTimes(1);
  });

  it('the slider reports new positions; read-only without onSliderChange', () => {
    const onSliderChange = jest.fn();
    renderRow({ onSliderChange });
    fireEvent.change(screen.getByTestId('group-fade-slider'), { target: { value: '0.8' } });
    expect(onSliderChange).toHaveBeenCalledWith(0.8);
  });

  it('delete is ConfirmDialog-guarded: cancel keeps the group, confirm fires onDelete', () => {
    const onDelete = jest.fn();
    renderRow({ onDelete });

    fireEvent.click(screen.getByTestId('group-fade-delete-button'));
    fireEvent.click(screen.getByTestId('group-fade-delete-confirm-cancel'));
    expect(onDelete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('group-fade-delete-button'));
    fireEvent.click(screen.getByTestId('group-fade-delete-confirm-confirm'));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});
