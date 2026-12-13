/**
 * ArrangerPanel — freshness poll → embedded-SPA refresh nudge
 * (Steve 2026-08-29, yapyap: the header badge read "cloud in sync" while the
 * SPA banner two inches below still said "2 layer(s) changed since the last
 * sync — press SYNC in the bar above"). The SPA's banner is the gateway
 * project detail it fetched on mount; it never re-polls. The host's 60s
 * arranger_status poll is the only thing that watches freshness over time,
 * so every change it observes must post 'sas-arranger:refresh'.
 *
 * Contract pinned here:
 *  - the first settled freshness result posts one refresh (covers the SPA
 *    having fetched before the host's first snapshot landed);
 *  - an identical poll result posts nothing;
 *  - a changed result (stale → in_sync) posts exactly one more;
 *  - an 'unavailable' result (bridge blip / unknown state) posts nothing.
 *
 * Same harness as ArrangerPanel.sync-state.test.tsx: outbound asserts filter
 * the postMessage spy by message type.
 */
import React from 'react';
import { render, act } from '@testing-library/react';

import { ArrangerPanel } from '../ArrangerPanel';

const ARRANGER_URL = 'http://localhost:5173/';
const ARRANGER_ORIGIN = 'http://localhost:5173';
const SYNC_REFRESH_MS = 60_000;

const STATUS_STALE_TWO_ADDED = {
  success: true,
  message: '0 changed, 2 added, 0 removed layer(s) since the last push',
  changes: {
    state: 'stale',
    changedLayers: [],
    addedLayers: [
      { scene_id: 'sc1', track_id: 't1', name: 'drum-1781464597153' },
      { scene_id: 'sc1', track_id: 't2', name: 'drum-1781463125273' },
    ],
    removedLayers: [],
  },
};
const STATUS_IN_SYNC = {
  success: true,
  message: 'Cloud bundle is up to date with the project.',
  changes: { state: 'in_sync', changedLayers: [], addedLayers: [], removedLayers: [] },
};
const STATUS_UNKNOWN_STATE = {
  success: true,
  message: 'Freshness: unknown',
  changes: { state: 'unknown', changedLayers: [], addedLayers: [], removedLayers: [] },
};

let statusResult: Record<string, unknown>;

function mockElectronAPI(): void {
  const execute = jest.fn(async (name: string) => {
    if (name === 'arranger_status') return { success: true, result: statusResult };
    return { success: true, result: { success: true, changes: {} } };
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).electronAPI = {
    auth: { getToken: jest.fn().mockResolvedValue({ success: true, token: 'header.payload.sig' }) },
    tools: { execute },
    gateway: { onAuthExpired: jest.fn().mockReturnValue(() => undefined) },
  };
}

interface Harness {
  refreshCalls: () => string[];
  flush: () => Promise<void>;
  poll: () => Promise<void>;
}

async function mountPanel(): Promise<Harness> {
  const { container } = render(
    <ArrangerPanel
      hostSignedIn={true}
      isAuthenticating={false}
      onSignIn={jest.fn()}
      boundDocumentId="doc-yapyap"
      boundProjectTitle="yapyap"
    />
  );
  const frame = container.querySelector('iframe') as HTMLIFrameElement;
  const postSpy = jest.spyOn(frame.contentWindow as Window, 'postMessage');
  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  await flush();
  const refreshCalls = (): string[] =>
    postSpy.mock.calls
      .filter((call) => (call[0] as { type?: unknown } | null)?.type === 'sas-arranger:refresh')
      .map((call) => call[1] as string);
  const poll = async (): Promise<void> => {
    await act(async () => {
      jest.advanceTimersByTime(SYNC_REFRESH_MS);
    });
    await flush();
  };
  return { refreshCalls, flush, poll };
}

describe('ArrangerPanel freshness poll → SPA refresh nudge', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    window.localStorage.setItem('sas.arranger.url', ARRANGER_URL);
    statusResult = STATUS_STALE_TWO_ADDED;
    mockElectronAPI();
  });

  afterEach(() => {
    jest.useRealTimers();
    window.localStorage.clear();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (window as any).electronAPI;
  });

  it('posts one refresh for the first settled result, none for identical polls, one per change', async () => {
    const h = await mountPanel();
    expect(h.refreshCalls()).toEqual([ARRANGER_ORIGIN]);

    // Same freshness again → the SPA already shows it; nothing to refetch.
    await h.poll();
    await h.poll();
    expect(h.refreshCalls()).toHaveLength(1);

    // The zombie rows were removed: stale → in_sync. The badge flips, and the
    // SPA banner must be told to refetch so it flips in the same breath.
    statusResult = STATUS_IN_SYNC;
    await h.poll();
    expect(h.refreshCalls()).toEqual([ARRANGER_ORIGIN, ARRANGER_ORIGIN]);

    // Settled again → quiet.
    await h.poll();
    expect(h.refreshCalls()).toHaveLength(2);
  });

  it('does not nudge the SPA for an unavailable/unknown freshness result', async () => {
    statusResult = STATUS_UNKNOWN_STATE;
    const h = await mountPanel();
    await h.poll();
    expect(h.refreshCalls()).toEqual([]);

    // Recovery to a real state is a change the SPA should see.
    statusResult = STATUS_IN_SYNC;
    await h.poll();
    expect(h.refreshCalls()).toEqual([ARRANGER_ORIGIN]);
  });
});
