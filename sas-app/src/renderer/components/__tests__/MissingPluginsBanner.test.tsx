import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { MissingPluginsBanner, type MissingPluginEntry } from '../MissingPluginsBanner';

function makeEntry(overrides: Partial<MissingPluginEntry> = {}): MissingPluginEntry {
  return {
    pluginId: '@example/missing',
    requiresRuntime: false,
    trackIds: ['t1'],
    audioTrackIds: [],
    ...overrides,
  };
}

describe('MissingPluginsBanner', () => {
  it('renders nothing when the missing list is empty', () => {
    const { container } = render(<MissingPluginsBanner missing={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders singular headline for one missing plugin', () => {
    render(<MissingPluginsBanner missing={[makeEntry()]} />);
    expect(
      screen.getByText(/1 plugin referenced by this project is not installed/i)
    ).toBeTruthy();
  });

  it('renders plural headline for multiple missing plugins', () => {
    render(
      <MissingPluginsBanner
        missing={[makeEntry({ pluginId: '@a/p' }), makeEntry({ pluginId: '@b/p' })]}
      />
    );
    expect(
      screen.getByText(/2 plugins referenced by this project are not installed/i)
    ).toBeTruthy();
  });

  it('describes baked fallback when no plugin requires runtime', () => {
    render(<MissingPluginsBanner missing={[makeEntry({ requiresRuntime: false })]} />);
    expect(screen.getByText(/Baked content keeps playing/i)).toBeTruthy();
  });

  it('describes mute policy when a plugin requires runtime', () => {
    render(<MissingPluginsBanner missing={[makeEntry({ requiresRuntime: true })]} />);
    expect(
      screen.getByText(/Live-generating plugins: affected tracks were muted/i)
    ).toBeTruthy();
  });

  it('hides itself and fires onDismiss when × is clicked', () => {
    const onDismiss = jest.fn();
    const { queryByTestId } = render(
      <MissingPluginsBanner missing={[makeEntry()]} onDismiss={onDismiss} />
    );
    fireEvent.click(screen.getByLabelText(/dismiss/i));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(queryByTestId('missing-plugins-banner')).toBeNull();
  });

  it('calls onShowAffectedTracks with both synth and audio track ids', () => {
    const onShow = jest.fn();
    render(
      <MissingPluginsBanner
        missing={[
          makeEntry({
            trackIds: ['t1', 't2'],
            audioTrackIds: ['a1'],
          }),
        ]}
        onShowAffectedTracks={onShow}
      />
    );
    fireEvent.click(screen.getByText('show'));
    expect(onShow).toHaveBeenCalledWith(['t1', 't2', 'a1']);
  });
});
