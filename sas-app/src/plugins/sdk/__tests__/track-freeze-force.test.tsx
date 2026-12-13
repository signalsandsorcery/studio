/**
 * Drawer Freeze tab — "Force re-render stem" (SDK 2.67.0).
 *
 * The escape hatch for sound the app CANNOT see move. Staleness is derived
 * from what reaches the database, so a third-party instrument's patch edited
 * inside its own plugin window (Massive X, Kontakt, Diva…) leaves the freeze
 * looking perfectly fresh while the stem keeps playing the previous sound.
 *
 * The control appears exactly where that trap lives — a freeze that CLAIMS to
 * be current — and is withheld on hosts that predate the option, because an
 * older host silently ignores `force` and re-installs the cached stem: the
 * precise wrong outcome the button exists to prevent.
 *
 * Sibling: `track-freeze-drawer.test.tsx` (the tab itself). Pin-harness
 * convention — imports the SDK SOURCE from the submodule.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { TrackDrawer } from '../../../../../sas-plugin-sdk/src/components/TrackDrawer';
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

const FROZEN_FRESH: TrackFreezeState = {
  ...LIVE,
  frozen: true,
  freezeId: 'frz-1',
  frozenAt: '2026-08-09T00:00:00.000Z',
  wavPath: '/tmp/stem.wav',
};

const FROZEN_STALE: TrackFreezeState = {
  ...FROZEN_FRESH,
  stale: true,
  staleReasons: ['sound'],
};

const LIVE_WITH_CACHED_STEM: TrackFreezeState = { ...LIVE, latentFreshFreeze: true };

type FreezeFn = (trackId: string, options?: { force?: boolean }) => Promise<TrackFreezeState>;

/**
 * A 2.67.0 host: `freezeTrack` DECLARES the options parameter, which is what
 * `useTrackFreeze` feature-detects (`freezeTrack.length >= 2`).
 */
function modernHost(initial: TrackFreezeState): {
  host: PluginHost;
  freezeTrack: jest.Mock<FreezeFn>;
} {
  const freezeTrack = jest.fn(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    (_trackId: string, _options?: { force?: boolean }): Promise<TrackFreezeState> =>
      Promise.resolve(FROZEN_FRESH)
  );
  const host = {
    getTrackFreezeState: jest.fn(() => Promise.resolve(initial)),
    freezeTrack,
    unfreezeTrack: jest.fn(() => Promise.resolve(LIVE_WITH_CACHED_STEM)),
  } as unknown as PluginHost;
  return { host, freezeTrack: freezeTrack as unknown as jest.Mock<FreezeFn> };
}

/** A pre-2.67.0 host: single-parameter `freezeTrack`, so `force` cannot work. */
function legacyHost(initial: TrackFreezeState): PluginHost {
  return {
    getTrackFreezeState: jest.fn(() => Promise.resolve(initial)),
    freezeTrack: jest.fn((_trackId: string) => Promise.resolve(FROZEN_FRESH)),
    unfreezeTrack: jest.fn(() => Promise.resolve(LIVE)),
  } as unknown as PluginHost;
}


function renderDrawer(host: PluginHost): void {
  render(
    <TrackDrawer
      activeTab={'freeze' as never}
      onTabChange={undefined as never}
      trackId="eng-1"
      externalFxHost={host}
      soundHistory={[{ label: 'Warm Pad', favorite: false }] as never}
      onRestoreSound={() => {}}
    />
  );
}

describe('TrackDrawer — force re-render stem', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('offers the override on a frozen track that claims to be FRESH', async () => {
    const { host, freezeTrack } = modernHost(FROZEN_FRESH);
    renderDrawer(host);

    const button = await screen.findByTestId('sdk-freeze-force');
    fireEvent.click(button);

    await waitFor(() =>
      expect(freezeTrack).toHaveBeenCalledWith('eng-1', { force: true })
    );
  });

  it('offers it on a LIVE track whose cached stem would make freezing "instant"', async () => {
    // "Instant" means re-using a stem that may predate a patch edit — the same
    // trap, one step earlier.
    const { host, freezeTrack } = modernHost(LIVE_WITH_CACHED_STEM);
    renderDrawer(host);

    fireEvent.click(await screen.findByTestId('sdk-freeze-force'));

    await waitFor(() =>
      expect(freezeTrack).toHaveBeenCalledWith('eng-1', { force: true })
    );
  });

  it('does NOT offer it when the freeze is already known to be stale', async () => {
    // The primary button already says "Re-freeze (render new stem)" — a second
    // way to do the same thing would just be noise.
    const { host } = modernHost(FROZEN_STALE);
    renderDrawer(host);

    await screen.findByTestId('sdk-freeze-primary');
    expect(screen.queryByTestId('sdk-freeze-force')).toBeNull();
  });

  it('does NOT offer it on a live track with no cached stem (a normal freeze renders anyway)', async () => {
    const { host } = modernHost(LIVE);
    renderDrawer(host);

    await screen.findByTestId('sdk-freeze-primary');
    expect(screen.queryByTestId('sdk-freeze-force')).toBeNull();
  });

  it('hides the control on a host that predates the option, rather than lying', async () => {
    renderDrawer(legacyHost(FROZEN_FRESH));

    await screen.findByTestId('sdk-freeze-primary');
    expect(screen.queryByTestId('sdk-freeze-force')).toBeNull();
  });

  it('leaves the ordinary freeze path un-forced', async () => {
    const { host, freezeTrack } = modernHost(LIVE);
    renderDrawer(host);

    fireEvent.click(await screen.findByTestId('sdk-freeze-primary'));

    await waitFor(() => expect(freezeTrack).toHaveBeenCalled());
    expect(freezeTrack.mock.calls[0][1]).toBeUndefined();
  });
});
