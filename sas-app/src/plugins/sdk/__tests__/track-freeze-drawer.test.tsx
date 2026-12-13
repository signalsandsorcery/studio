/**
 * Drawer Freeze tab (deep-freeze-and-export.md §9) — SDK 2.46.0.
 *
 * Imports the SDK SOURCE from the submodule (the pin-harness convention from
 * PanelMasterStrip.test.tsx) and drives TrackDrawer with a mock host:
 *  - the tab is CAPABILITY-GATED: hosts without getTrackFreezeState never
 *    grow it (panels pass externalFxHost unconditionally, old hosts no-op),
 *  - the Freeze tab reads state and freeze/unfreeze drive the host,
 *  - while frozen, the sound-editing tabs yield to the frozen-lock notice
 *    (their controls would be inaudible — the chain is disabled),
 *  - proven-missing plugins disable unfreeze and name the remedy.
 */

import React from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { TrackDrawer, type DrawerTab } from '../../../../../sas-plugin-sdk/src/components/TrackDrawer';
import type {
  PluginHost,
  TrackFreezeState,
} from '../../../../../sas-plugin-sdk/src/types/plugin-sdk.types';

const LIVE: TrackFreezeState = {
  frozen: false,
  stale: false,
  staleReasons: [],
  missingDeps: [],
  deps: [],
  latentFreshFreeze: false,
};

const FROZEN: TrackFreezeState = {
  ...LIVE,
  frozen: true,
  freezeId: 'frz-1',
  frozenAt: '2026-07-25T00:00:00.000Z',
  wavPath: '/tmp/stem.wav',
};

interface FreezeHostMock {
  getTrackFreezeState: jest.Mock<(trackId: string) => Promise<TrackFreezeState>>;
  freezeTrack: jest.Mock<(trackId: string) => Promise<TrackFreezeState>>;
  unfreezeTrack: jest.Mock<(trackId: string) => Promise<TrackFreezeState>>;
}

function freezeHost(initial: TrackFreezeState): { host: PluginHost; mocks: FreezeHostMock } {
  const mocks: FreezeHostMock = {
    getTrackFreezeState: jest.fn<(trackId: string) => Promise<TrackFreezeState>>().mockResolvedValue(initial),
    freezeTrack: jest.fn<(trackId: string) => Promise<TrackFreezeState>>().mockResolvedValue(FROZEN),
    unfreezeTrack: jest
      .fn<(trackId: string) => Promise<TrackFreezeState>>()
      .mockResolvedValue({ ...LIVE, latentFreshFreeze: true }),
  };
  return { host: mocks as unknown as PluginHost, mocks };
}


function renderDrawer(opts: {
  host?: PluginHost;
  activeTab?: 'fx' | 'history' | 'freeze';
  onTabChange?: (tab: string) => void;
}): void {
  render(
    <TrackDrawer
      activeTab={(opts.activeTab ?? 'freeze') as never}
      onTabChange={opts.onTabChange as never}
      trackId="eng-1"
      externalFxHost={opts.host}
      soundHistory={[{ label: 'Warm Pad', favorite: false }] as never}
      onRestoreSound={() => {}}
    />
  );
}

describe('TrackDrawer — Freeze tab', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('capability gate: hosts without getTrackFreezeState never grow the tab', () => {
    renderDrawer({ host: {} as PluginHost, activeTab: 'history' });
    expect(screen.queryByTestId('sdk-drawer-tab-freeze')).toBeNull();
    expect(screen.queryByTestId('sdk-drawer-freeze')).toBeNull();
  });

  it('reads state on mount and freezes via the host', async () => {
    const { host, mocks } = freezeHost(LIVE);
    renderDrawer({ host, activeTab: 'freeze' });

    await waitFor(() => expect(mocks.getTrackFreezeState).toHaveBeenCalledWith('eng-1'));
    await screen.findByText(/Live — playing through/);

    fireEvent.click(screen.getByTestId('sdk-freeze-primary'));
    await waitFor(() => expect(mocks.freezeTrack).toHaveBeenCalledWith('eng-1'));
    await screen.findByText(/❄ Frozen — playing the rendered stem/);
  });

  it('while frozen, sound-editing tabs yield to the frozen-lock notice', async () => {
    const { host } = freezeHost(FROZEN);
    const onTabChange = jest.fn();
    renderDrawer({ host, activeTab: 'history', onTabChange: onTabChange as never });

    await screen.findByTestId('sdk-drawer-frozen-lock');
    // The history list is NOT rendered while locked.
    expect(screen.queryByTestId('sdk-history-list')).toBeNull();

    fireEvent.click(screen.getByTestId('sdk-drawer-frozen-goto'));
    expect(onTabChange).toHaveBeenCalledWith('freeze');
  });

  it('reopens the same History after thaw and recalls the selected saved entry', async () => {
    const { host, mocks } = freezeHost(FROZEN);
    const onRestoreSound = jest.fn();
    let finishThaw!: (state: TrackFreezeState) => void;
    mocks.unfreezeTrack.mockReturnValueOnce(new Promise((resolve) => {
      finishThaw = resolve;
    }));

    function HistoryDrawer(): React.ReactElement {
      const [tab, setTab] = React.useState<DrawerTab>('history');
      return (
        <TrackDrawer
          activeTab={tab}
          onTabChange={setTab}
          trackId="eng-1"
          externalFxHost={host}
          soundHistory={[
            { label: 'Preset A', descriptor: 'synthetic-a' },
            { label: 'Preset B', descriptor: 'synthetic-b' },
          ]}
          soundHistoryCursor={1}
          onRestoreSound={onRestoreSound}
        />
      );
    }

    render(<HistoryDrawer />);
    await screen.findByTestId('sdk-drawer-frozen-lock');
    fireEvent.click(screen.getByTestId('sdk-drawer-frozen-goto'));
    fireEvent.click(await screen.findByTestId('sdk-freeze-primary'));
    expect(mocks.unfreezeTrack).toHaveBeenCalledWith('eng-1');

    fireEvent.click(screen.getByTestId('sdk-drawer-tab-history'));
    expect(screen.getByTestId('sdk-drawer-frozen-lock')).toBeTruthy();
    expect(screen.queryByTestId('sdk-history-list')).toBeNull();

    await act(async () => finishThaw({ ...LIVE, latentFreshFreeze: true }));
    const selected = await screen.findByRole('button', { name: /Preset B/ });
    expect(selected.getAttribute('aria-current')).toBe('true');
    expect(screen.queryByTestId('sdk-drawer-frozen-lock')).toBeNull();
    expect(onRestoreSound).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Preset A/ }));
    expect(onRestoreSound).toHaveBeenCalledTimes(1);
    expect(onRestoreSound).toHaveBeenCalledWith(0);
  });

  it('proven-missing plugins disable unfreeze and name the remedy', async () => {
    const { host } = freezeHost({
      ...FROZEN,
      missingDeps: [{ identifier: 'VST3-Diva-x', name: 'Diva', kind: 'instrument' }],
      deps: [{ identifier: 'VST3-Diva-x', name: 'Diva', kind: 'instrument' }],
    });
    renderDrawer({ host, activeTab: 'freeze' });

    const notice = await screen.findByTestId('sdk-freeze-missing-deps');
    expect(notice.textContent).toContain('Diva');
    const primary = screen.getByTestId('sdk-freeze-primary') as HTMLButtonElement;
    expect(primary.disabled).toBe(true);
  });
});
