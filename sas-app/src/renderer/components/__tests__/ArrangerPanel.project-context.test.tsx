/**
 * ArrangerPanel — the 'sas-arranger:project-context' handoff (Steve
 * 2026-08-23: the embed must follow the app's bound project).
 *
 * Contract pinned here:
 *  - the context is posted in reply to every SPA 'token-request' (the
 *    guaranteed delivery path) with the exact {type, documentId, title}
 *    payload, targeted at the arranger's origin;
 *  - a bound-project change (documentId OR title) posts exactly one update;
 *  - identical props never re-post (dedup);
 *  - with no bound project, NOTHING is ever posted.
 *
 * Same harness as ArrangerPanel.cover.test.tsx. Outbound asserts filter the
 * contentWindow postMessage spy by message type — token posts interleave on
 * the same window, so raw call counts are never asserted.
 */
import React from 'react';
import { render, act } from '@testing-library/react';

import { ArrangerPanel } from '../ArrangerPanel';

const ARRANGER_URL = 'http://localhost:5173/';
const ARRANGER_ORIGIN = 'http://localhost:5173';

let getToken: jest.Mock;

function mockElectronAPI(): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).electronAPI = {
    auth: { getToken },
    tools: {
      execute: jest.fn().mockResolvedValue({
        success: true,
        result: { success: true, changes: { state: 'in_sync' } },
      }),
    },
    gateway: { onAuthExpired: jest.fn().mockReturnValue(() => undefined) },
  };
}

interface PanelProps {
  boundDocumentId: string | null;
  boundProjectTitle: string | null;
}

function panel({ boundDocumentId, boundProjectTitle }: PanelProps): JSX.Element {
  return (
    <ArrangerPanel
      hostSignedIn={true}
      isAuthenticating={false}
      onSignIn={jest.fn()}
      boundDocumentId={boundDocumentId}
      boundProjectTitle={boundProjectTitle}
    />
  );
}

interface Harness {
  rerender: (ui: React.ReactElement) => void;
  frame: HTMLIFrameElement;
  postSpy: jest.SpyInstance;
  contextCalls: () => Array<{ payload: Record<string, unknown>; targetOrigin: string }>;
  handshake: () => Promise<void>;
}

async function mountPanel(props: PanelProps): Promise<Harness> {
  const { container, rerender } = render(panel(props));
  const frame = container.querySelector('iframe') as HTMLIFrameElement;
  const postSpy = jest.spyOn(frame.contentWindow as Window, 'postMessage');
  // Flush the mount effects (async token read, initial context push).
  await act(async () => {
    await Promise.resolve();
  });
  const contextCalls = (): Array<{ payload: Record<string, unknown>; targetOrigin: string }> =>
    postSpy.mock.calls
      .filter(
        (call) =>
          (call[0] as { type?: unknown } | null)?.type === 'sas-arranger:project-context'
      )
      .map((call) => ({
        payload: call[0] as Record<string, unknown>,
        targetOrigin: call[1] as string,
      }));
  const handshake = async (): Promise<void> => {
    const event = new MessageEvent('message', {
      data: { type: 'sas-arranger:token-request' },
      origin: ARRANGER_ORIGIN,
    });
    Object.defineProperty(event, 'source', { value: frame.contentWindow });
    await act(async () => {
      window.dispatchEvent(event);
      await Promise.resolve();
    });
  };
  return { rerender, frame, postSpy, contextCalls, handshake };
}

describe('ArrangerPanel project context', () => {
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

  it('replies to the SPA token-request with the exact bound-project payload', async () => {
    const h = await mountPanel({ boundDocumentId: 'doc-funk', boundProjectTitle: 'Funk Beats' });
    const before = h.contextCalls().length;
    await h.handshake();
    const calls = h.contextCalls();
    // Forced reply: posts even though the mount push already sent this value.
    expect(calls.length).toBe(before + 1);
    expect(calls[calls.length - 1].payload).toEqual({
      type: 'sas-arranger:project-context',
      documentId: 'doc-funk',
      title: 'Funk Beats',
    });
  });

  it('never posts a context while no project is bound', async () => {
    const h = await mountPanel({ boundDocumentId: null, boundProjectTitle: null });
    await h.handshake();
    await act(async () => {
      jest.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(h.contextCalls()).toEqual([]);
  });

  it('posts exactly one update when the bound project changes', async () => {
    const h = await mountPanel({ boundDocumentId: 'doc-funk', boundProjectTitle: 'Funk Beats' });
    await h.handshake();
    const before = h.contextCalls().length;

    await act(async () => {
      h.rerender(panel({ boundDocumentId: 'doc-jazz', boundProjectTitle: 'Jazz Beats' }));
      await Promise.resolve();
    });

    const calls = h.contextCalls();
    expect(calls.length).toBe(before + 1);
    expect(calls[calls.length - 1].payload).toEqual({
      type: 'sas-arranger:project-context',
      documentId: 'doc-jazz',
      title: 'Jazz Beats',
    });
  });

  it('posts exactly one update when only the title changes', async () => {
    const h = await mountPanel({ boundDocumentId: 'doc-funk', boundProjectTitle: 'Funk Beats' });
    await h.handshake();
    const before = h.contextCalls().length;

    await act(async () => {
      h.rerender(panel({ boundDocumentId: 'doc-funk', boundProjectTitle: 'Funkier Beats' }));
      await Promise.resolve();
    });

    const calls = h.contextCalls();
    expect(calls.length).toBe(before + 1);
    expect(calls[calls.length - 1].payload).toMatchObject({ title: 'Funkier Beats' });
  });

  it('does not re-post for an unchanged bound project', async () => {
    const h = await mountPanel({ boundDocumentId: 'doc-funk', boundProjectTitle: 'Funk Beats' });
    await h.handshake();
    const before = h.contextCalls().length;

    await act(async () => {
      h.rerender(panel({ boundDocumentId: 'doc-funk', boundProjectTitle: 'Funk Beats' }));
      await Promise.resolve();
    });

    expect(h.contextCalls().length).toBe(before);
  });

  it('targets every context post at the arranger origin', async () => {
    const h = await mountPanel({ boundDocumentId: 'doc-funk', boundProjectTitle: 'Funk Beats' });
    await h.handshake();
    await act(async () => {
      h.rerender(panel({ boundDocumentId: 'doc-jazz', boundProjectTitle: null }));
      await Promise.resolve();
    });
    const calls = h.contextCalls();
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.targetOrigin).toBe(ARRANGER_ORIGIN);
    }
  });
});
