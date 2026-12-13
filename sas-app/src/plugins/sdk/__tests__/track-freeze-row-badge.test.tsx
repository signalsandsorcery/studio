/**
 * Track-row ❄ badge (deep-freeze-and-export.md §9, freeze hierarchy) —
 * SDK 2.47.0. Imports the SDK SOURCE from the submodule (pin-harness
 * convention). Verifies:
 *  - the always-mounted ROW owns the freeze state (one fetch feeds badge +
 *    drawer; the drawer no longer fetches when the row provides state),
 *  - badge variants: ❄ frozen · ⚠❄ stale · ❄! missing deps · nothing when
 *    live or on hosts without the surface.
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { TrackRow } from '../../../../../sas-plugin-sdk/src/components/TrackRow';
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

function hostWith(state: TrackFreezeState): {
  host: PluginHost;
  getState: jest.Mock<(trackId: string) => Promise<TrackFreezeState>>;
} {
  const getState = jest.fn<(trackId: string) => Promise<TrackFreezeState>>().mockResolvedValue(state);
  const host = {
    getTrackFreezeState: getState,
    freezeTrack: jest.fn(),
    unfreezeTrack: jest.fn(),
  } as unknown as PluginHost;
  return { host, getState };
}

function renderRow(host?: PluginHost, drawerOpen = false): void {
  render(
    <TrackRow
      track={{ id: 'eng-1', name: 'Bass' }}
      runtimeState={{ muted: false, solo: false, volume: 0.75, pan: 0 }}
      drawerOpen={drawerOpen}
      drawerTab="freeze"
      externalFxHost={host}
      onToggleDrawer={() => {}}
      onMuteToggle={() => {}}
      onSoloToggle={() => {}}
      onVolumeChange={() => {}}
      onPanChange={() => {}}
    />
  );
}

describe('TrackRow — ❄ freeze badge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('shows ❄ (accent) when frozen and fresh', async () => {
    const { host } = hostWith({ ...LIVE, frozen: true });
    renderRow(host);
    const badge = await screen.findByTestId('sdk-track-freeze-badge');
    expect(badge.textContent).toBe('❄');
  });

  it('shows ⚠❄ when stale and ❄! when deps are missing', async () => {
    const { host } = hostWith({ ...LIVE, frozen: true, stale: true, staleReasons: ['midi'] });
    renderRow(host);
    expect((await screen.findByTestId('sdk-track-freeze-badge')).textContent).toBe('⚠❄');
  });

  it('shows ❄! with the plugin named when deps are missing', async () => {
    const { host } = hostWith({
      ...LIVE,
      frozen: true,
      missingDeps: [{ identifier: 'VST3-Serum-x', name: 'Serum', kind: 'instrument' }],
      deps: [{ identifier: 'VST3-Serum-x', name: 'Serum', kind: 'instrument' }],
    });
    renderRow(host);
    const badge = await screen.findByTestId('sdk-track-freeze-badge');
    expect(badge.textContent).toBe('❄!');
    expect(badge.getAttribute('title')).toContain('Serum');
  });

  // SDK 3.3.0: the badge became a toggle, so a LIVE track now shows a dimmed
  // ❄ to freeze from (it used to render nothing). Hosts without the freeze
  // surface still render nothing at all — the control is capability-gated, not
  // merely disabled. Toggle behaviour itself: track-freeze-row-toggle.test.tsx.
  it('renders a dimmed ❄ when live, and nothing on hosts without the surface', async () => {
    const { host, getState } = hostWith(LIVE);
    renderRow(host);
    await waitFor(() => expect(getState).toHaveBeenCalled());
    const live = await screen.findByTestId('sdk-track-freeze-badge');
    expect(live.textContent).toBe('❄');
    expect(live.className).toContain('text-sas-muted/50');

    renderRow({} as PluginHost);
    expect(screen.queryAllByTestId('sdk-track-freeze-badge')).toHaveLength(1);
  });

  it('the ROW owns the state: opening the drawer does not fetch again', async () => {
    const { host, getState } = hostWith({ ...LIVE, frozen: true });
    renderRow(host, true); // drawer open on the freeze tab

    await screen.findByTestId('sdk-track-freeze-badge');
    await screen.findByTestId('sdk-drawer-freeze');
    // One fetch total — row-owned state feeds both surfaces.
    expect(getState).toHaveBeenCalledTimes(1);
  });
});
