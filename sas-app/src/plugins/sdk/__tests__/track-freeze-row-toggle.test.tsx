/**
 * Track-row ❄ TOGGLE (SDK 3.3.0). The row badge became a button: one click
 * freezes a live track, one click unfreezes a frozen one, with NO confirmation
 * dialog on either path (freeze is reversible, and the stem is kept for an
 * instant re-freeze — a modal would only tax the common case).
 *
 * Imports the SDK SOURCE from the submodule (pin-harness convention), so these
 * assertions bind the shipped component, not a copy.
 *
 * Covers: both directions, the absence of a confirm step, the states where the
 * toggle must be inert (missing deps / busy / not freezable), failure feedback,
 * and the 'sas:freeze-changed' broadcast the scene + project ❄ rollups ride on.
 */

import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';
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
  freezable: true,
};

const FROZEN: TrackFreezeState = { ...LIVE, frozen: true };

interface Harness {
  host: PluginHost;
  getState: jest.Mock<(trackId: string) => Promise<TrackFreezeState>>;
  freezeTrack: jest.Mock<(trackId: string, options?: { force?: boolean }) => Promise<TrackFreezeState>>;
  unfreezeTrack: jest.Mock<(trackId: string) => Promise<TrackFreezeState>>;
  showToast: jest.Mock<(type: string, title: string, message?: string) => void>;
}

function hostWith(state: TrackFreezeState, overrides?: Partial<Harness>): Harness {
  const getState = jest
    .fn<(trackId: string) => Promise<TrackFreezeState>>()
    .mockResolvedValue(state);
  const freezeTrack =
    overrides?.freezeTrack ??
    jest
      .fn<(trackId: string, options?: { force?: boolean }) => Promise<TrackFreezeState>>()
      .mockResolvedValue(FROZEN);
  const unfreezeTrack =
    overrides?.unfreezeTrack ??
    jest.fn<(trackId: string) => Promise<TrackFreezeState>>().mockResolvedValue(LIVE);
  const showToast = jest.fn<(type: string, title: string, message?: string) => void>();
  const host = { getTrackFreezeState: getState, freezeTrack, unfreezeTrack, showToast } as unknown as PluginHost;
  return { host, getState, freezeTrack, unfreezeTrack, showToast };
}

function renderRow(host?: PluginHost): void {
  render(
    <TrackRow
      track={{ id: 'eng-1', name: 'Bass' }}
      runtimeState={{ muted: false, solo: false, volume: 0.75, pan: 0 }}
      drawerOpen={false}
      drawerTab="fx"
      externalFxHost={host}
      onToggleDrawer={() => {}}
      onMuteToggle={() => {}}
      onSoloToggle={() => {}}
      onVolumeChange={() => {}}
      onPanChange={() => {}}
    />
  );
}

/** The ❄ control, once the row's first freeze read has resolved. */
async function freezeButton(): Promise<HTMLButtonElement> {
  return (await screen.findByTestId('sdk-track-freeze-badge')) as HTMLButtonElement;
}

describe('TrackRow — ❄ freeze toggle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('offers a dimmed ❄ on a LIVE track and freezes it on one click — no confirmation', async () => {
    const { host, freezeTrack } = hostWith(LIVE);
    renderRow(host);

    const btn = await freezeButton();
    expect(btn.tagName).toBe('BUTTON');
    expect(btn.textContent).toBe('❄');
    expect(btn.disabled).toBe(false);

    await act(async () => {
      btn.click();
    });

    // Straight through — no dialog stands between the click and the render.
    expect(freezeTrack).toHaveBeenCalledWith('eng-1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('unfreezes a FROZEN track on one click — no confirmation', async () => {
    const { host, unfreezeTrack, freezeTrack } = hostWith(FROZEN);
    renderRow(host);

    const btn = await freezeButton();
    await act(async () => {
      btn.click();
    });

    expect(unfreezeTrack).toHaveBeenCalledWith('eng-1');
    expect(freezeTrack).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a STALE freeze toggles off (the drawer keeps the re-freeze path)', async () => {
    const { host, unfreezeTrack } = hostWith({ ...FROZEN, stale: true, staleReasons: ['midi'] });
    renderRow(host);

    const btn = await freezeButton();
    expect(btn.textContent).toBe('⚠❄');
    await act(async () => {
      btn.click();
    });
    expect(unfreezeTrack).toHaveBeenCalledWith('eng-1');
  });

  it('is inert while the recorded plugins are missing — unfreeze cannot rebuild that chain', async () => {
    const { host, unfreezeTrack } = hostWith({
      ...FROZEN,
      missingDeps: [{ identifier: 'VST3-Serum-x', name: 'Serum', kind: 'instrument' }],
      deps: [{ identifier: 'VST3-Serum-x', name: 'Serum', kind: 'instrument' }],
    });
    renderRow(host);

    const btn = await freezeButton();
    expect(btn.textContent).toBe('❄!');
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('title')).toContain('Serum');

    await act(async () => {
      btn.click();
    });
    expect(unfreezeTrack).not.toHaveBeenCalled();
  });

  it('renders nothing when the host reports the track is not freezable (transition scene)', async () => {
    const { host, getState } = hostWith({ ...LIVE, freezable: false });
    renderRow(host);

    await waitFor(() => expect(getState).toHaveBeenCalled());
    expect(screen.queryByTestId('sdk-track-freeze-badge')).toBeNull();
  });

  it('treats a host that omits `freezable` as freezable (older hosts keep the control)', async () => {
    const legacy: TrackFreezeState = { ...LIVE };
    delete legacy.freezable;
    const { host } = hostWith(legacy);
    renderRow(host);

    expect((await freezeButton()).disabled).toBe(false);
  });

  it('disables itself while a render is in flight', async () => {
    let release: (s: TrackFreezeState) => void = () => {};
    const slowFreeze = jest
      .fn<(trackId: string, options?: { force?: boolean }) => Promise<TrackFreezeState>>()
      .mockImplementation(
        () =>
          new Promise<TrackFreezeState>((resolve) => {
            release = resolve;
          })
      );
    const { host } = hostWith(LIVE, { freezeTrack: slowFreeze } as Partial<Harness>);
    renderRow(host);

    const btn = await freezeButton();
    await act(async () => {
      btn.click();
    });

    expect((await freezeButton()).disabled).toBe(true);
    expect((await freezeButton()).getAttribute('title')).toContain('Rendering stem');

    await act(async () => {
      release(FROZEN);
    });
    expect(slowFreeze).toHaveBeenCalledTimes(1);
  });

  it('toasts the refusal when a freeze fails — the click has nowhere else to report', async () => {
    const failing = jest
      .fn<(trackId: string, options?: { force?: boolean }) => Promise<TrackFreezeState>>()
      .mockRejectedValue(new Error('Cannot freeze "Bass" while playback is running'));
    const { host, showToast } = hostWith(LIVE, { freezeTrack: failing } as Partial<Harness>);
    renderRow(host);

    // Resolve the control BEFORE act(): findBy* polls via waitFor, which does
    // not advance inside an act() callback.
    const btn = await freezeButton();
    await act(async () => {
      btn.click();
    });

    await waitFor(() => expect(showToast).toHaveBeenCalled());
    expect(showToast.mock.calls[0][0]).toBe('error');
    expect(showToast.mock.calls[0][2]).toContain('playback is running');
  });

  it("broadcasts 'sas:freeze-changed' so the scene and project ❄ rollups follow the row", async () => {
    const { host } = hostWith(LIVE);
    const seen: Array<string | undefined> = [];
    const listener = (e: Event): void => {
      seen.push((e as CustomEvent<{ trackId?: string }>).detail?.trackId);
    };
    window.addEventListener('sas:freeze-changed', listener);
    try {
      renderRow(host);
      const btn = await freezeButton();
      await act(async () => {
        btn.click();
      });
      await waitFor(() => expect(seen).toEqual(['eng-1']));
    } finally {
      window.removeEventListener('sas:freeze-changed', listener);
    }
  });

  it('ignores its own broadcast echo — the action already returned fresh state', async () => {
    const { host, getState } = hostWith(LIVE);
    renderRow(host);
    await freezeButton();
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(1));

    // Another row's toggle: refetch. Our own: skip.
    await act(async () => {
      window.dispatchEvent(new CustomEvent('sas:freeze-changed', { detail: { trackId: 'eng-2' } }));
    });
    await waitFor(() => expect(getState).toHaveBeenCalledTimes(2));

    await act(async () => {
      window.dispatchEvent(new CustomEvent('sas:freeze-changed', { detail: { trackId: 'eng-1' } }));
    });
    expect(getState).toHaveBeenCalledTimes(2);
  });
});
