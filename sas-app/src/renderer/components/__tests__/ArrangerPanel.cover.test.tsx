/**
 * ArrangerPanel — the cover that keeps the embedded arranger from ever looking
 * like a web page in a box.
 *
 * The contract under test:
 *   - the frame is covered from the very first paint (no white flash);
 *   - no host token ⇒ the branded signed-out cover, never the SPA's own notice;
 *   - the cover lifts only when the host is signed in AND the SPA has proven it
 *     booted, where "proven" is ANY postMessage from our own frame (every
 *     deployed embed build posts 'token-request' at boot — the host must not
 *     need an SPA change to reveal its content);
 *   - a frame that never speaks becomes the 'unreachable' cover instead of
 *     Chrome's network-error page — the case the app-level signup gate
 *     deliberately does NOT catch, since it stands down on 'unreachable'
 *     profile failures so an offline launch can't lock a user out;
 *   - that state is derived, never latched: a late handshake still reveals the
 *     arranger.
 */

import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { ArrangerPanel } from '../ArrangerPanel';

const ARRANGER_URL = 'http://localhost:5173/';
const ARRANGER_ORIGIN = 'http://localhost:5173';

let getToken: jest.Mock;

function mockElectronAPI(): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).electronAPI = {
    auth: { getToken },
    tools: {
      // arranger_status: report in_sync so the header settles and the SYNC
      // button stays out of the way — this suite is about the cover.
      execute: jest.fn().mockResolvedValue({
        success: true,
        result: { success: true, changes: { state: 'in_sync' } },
      }),
    },
    gateway: { onAuthExpired: jest.fn().mockReturnValue(() => undefined) },
  };
}

function renderPanel(): ReturnType<typeof render> {
  return render(
    <ArrangerPanel
      hostSignedIn={true}
      isAuthenticating={false}
      onSignIn={jest.fn()}
      boundDocumentId={null}
      boundProjectTitle={null}
    />
  );
}

/** Simulate the SPA's boot 'token-request' arriving from our own frame. */
function handshake(container: HTMLElement): void {
  const frame = container.querySelector('iframe') as HTMLIFrameElement;
  const event = new MessageEvent('message', {
    data: { type: 'sas-arranger:token-request' },
    origin: ARRANGER_ORIGIN,
  });
  Object.defineProperty(event, 'source', { value: frame.contentWindow });
  window.dispatchEvent(event);
}

describe('ArrangerPanel cover', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    window.localStorage.setItem('sas.arranger.url', ARRANGER_URL);
    getToken = jest.fn().mockResolvedValue({ success: true, token: 'header.payload.sig' });
    mockElectronAPI();
  });

  afterEach(() => {
    jest.useRealTimers();
    window.localStorage.clear();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (window as any).electronAPI;
  });

  it('covers the frame on the very first paint, before auth is known', () => {
    const { getByTestId } = renderPanel();
    expect(getByTestId('arranger-cover').getAttribute('data-variant')).toBe('connecting');
  });

  it('shows the branded signed-out cover when the host holds no token', async () => {
    getToken.mockResolvedValue({ success: true, token: null });
    const { getByTestId } = renderPanel();

    await act(async () => {
      await Promise.resolve();
    });

    expect(getByTestId('arranger-cover').getAttribute('data-variant')).toBe('signed_out');
  });

  it('lifts the cover once the host is signed in and the SPA handshakes', async () => {
    const { container, queryByTestId } = renderPanel();

    await act(async () => {
      await Promise.resolve();
    });
    act(() => handshake(container));
    // Held through the fade so the arranger does not pop in.
    await act(async () => {
      jest.advanceTimersByTime(400);
    });

    expect(queryByTestId('arranger-cover')).toBeNull();
  });

  it('falls back to the unreachable cover when the frame never speaks', async () => {
    const { getByTestId } = renderPanel();

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      jest.advanceTimersByTime(12_500);
    });

    expect(getByTestId('arranger-cover').getAttribute('data-variant')).toBe('unreachable');
  });

  it('is derived, not latched — a late handshake still reveals the arranger', async () => {
    const { container, getByTestId, queryByTestId } = renderPanel();

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      jest.advanceTimersByTime(12_500);
    });
    expect(getByTestId('arranger-cover').getAttribute('data-variant')).toBe('unreachable');

    act(() => handshake(container));
    await act(async () => {
      jest.advanceTimersByTime(400);
    });

    expect(queryByTestId('arranger-cover')).toBeNull();
  });

  it('signed-out wins over unreachable — sign-in is the actionable fix', async () => {
    getToken.mockResolvedValue({ success: true, token: null });
    const { getByTestId } = renderPanel();

    await act(async () => {
      jest.advanceTimersByTime(12_500);
    });

    expect(getByTestId('arranger-cover').getAttribute('data-variant')).toBe('signed_out');
  });

  it('Retry remounts the frame and restarts the watchdog', async () => {
    const { container, getByText, getByTestId } = renderPanel();

    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      jest.advanceTimersByTime(12_500);
    });
    const firstFrame = container.querySelector('iframe');

    await act(async () => {
      getByText('Retry').click();
    });

    expect(container.querySelector('iframe')).not.toBe(firstFrame);
    // Watchdog restarted: back to 'connecting' rather than stuck on the error.
    await waitFor(() =>
      expect(getByTestId('arranger-cover').getAttribute('data-variant')).toBe('connecting')
    );
  });

  it('re-reads the token when the host session changes', async () => {
    const { rerender } = render(
      <ArrangerPanel
        hostSignedIn={false}
        isAuthenticating={false}
        onSignIn={jest.fn()}
        boundDocumentId={null}
        boundProjectTitle={null}
      />
    );
    await act(async () => {
      await Promise.resolve();
    });
    const callsAfterMount = getToken.mock.calls.length;

    // Sign-in landed: don't make the SPA wait out the 20s poll.
    await act(async () => {
      rerender(
        <ArrangerPanel
          hostSignedIn={true}
          isAuthenticating={false}
          onSignIn={jest.fn()}
          boundDocumentId={null}
          boundProjectTitle={null}
        />
      );
    });

    expect(getToken.mock.calls.length).toBeGreaterThan(callsAfterMount);
  });
});
