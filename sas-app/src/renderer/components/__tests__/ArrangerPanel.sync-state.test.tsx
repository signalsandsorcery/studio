/**
 * ArrangerPanel — the 'sas-arranger:sync-state' handoff + SYNC busy indicator
 * (Steve 2026-08-28: the embedded SPA's "push from the desktop app" banner
 * and the SYNC button two inches above it must speak with one voice, and
 * the button should show it is WORKING, not merely greyed out).
 *
 * Contract pinned here:
 *  - the current phase is posted in reply to every SPA 'token-request'
 *    (guaranteed delivery) with the exact {type, phase, message} payload,
 *    targeted at the arranger's origin;
 *  - each push-phase transition posts exactly one update: idle → armed →
 *    running (with the progress text) → idle on completion;
 *  - progress-text changes within 'running' re-post; identical polls do not;
 *  - a blocked push posts phase 'blocked' with the reason;
 *  - the SYNC button renders a spinner and aria-busy only while running.
 *
 * Same harness as ArrangerPanel.project-context.test.tsx: outbound asserts
 * filter the postMessage spy by message type.
 */
import React from 'react';
import { render, act, fireEvent, screen } from '@testing-library/react';

import { ArrangerPanel } from '../ArrangerPanel';

const ARRANGER_URL = 'http://localhost:5173/';
const ARRANGER_ORIGIN = 'http://localhost:5173';

let getToken: jest.Mock;
let execute: jest.Mock;
let jobStatus: { status: string; progressMessage?: string };
let pushResult: { success: boolean; error?: string; message?: string; changes?: Record<string, unknown> };
/**
 * arranger_status has TWO never-pushed shapes: the error envelope (no cloud
 * row at all) and — since the embed started creating the cloud row so it can
 * follow the bound project (2026-08-23) — a SUCCESS envelope whose freshness
 * state is 'never_pushed' (row exists, no sealed bundle). Both must enable
 * SYNC; the second one used to fall into 'unavailable' and grey it out
 * (Steve 2026-08-28, brostep: header read the raw string "never_pushed").
 */
let statusResult: Record<string, unknown>;
const STATUS_NEVER_PUSHED_ERROR = { success: false, error: 'never_pushed' };
const STATUS_NEVER_PUSHED_SUCCESS = {
  success: true,
  message: 'Freshness: never_pushed',
  changes: { state: 'never_pushed', changedLayers: [], addedLayers: [], removedLayers: [] },
};

function mockElectronAPI(): void {
  execute = jest.fn(async (name: string) => {
    switch (name) {
      case 'arranger_status':
        return { success: true, result: statusResult };
      case 'arranger_push':
        return { success: true, result: pushResult };
      case 'get_job_status':
        return { success: true, result: { success: true, changes: jobStatus } };
      default:
        return { success: true, result: { success: true, changes: {} } };
    }
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).electronAPI = {
    auth: { getToken },
    tools: { execute },
    gateway: { onAuthExpired: jest.fn().mockReturnValue(() => undefined) },
  };
}

function panel(): JSX.Element {
  return (
    <ArrangerPanel
      hostSignedIn={true}
      isAuthenticating={false}
      onSignIn={jest.fn()}
      boundDocumentId="doc-funk"
      boundProjectTitle="Funk Beats"
    />
  );
}

interface SyncPost {
  payload: { type: string; phase: string; message: string | null };
  targetOrigin: string;
}

interface Harness {
  frame: HTMLIFrameElement;
  syncCalls: () => SyncPost[];
  handshake: () => Promise<void>;
  flush: () => Promise<void>;
  syncButton: () => HTMLButtonElement;
}

async function mountPanel(): Promise<Harness> {
  const { container } = render(panel());
  const frame = container.querySelector('iframe') as HTMLIFrameElement;
  const postSpy = jest.spyOn(frame.contentWindow as Window, 'postMessage');
  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  await flush();
  const syncCalls = (): SyncPost[] =>
    postSpy.mock.calls
      .filter((call) => (call[0] as { type?: unknown } | null)?.type === 'sas-arranger:sync-state')
      .map((call) => ({
        payload: call[0] as SyncPost['payload'],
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
  const syncButton = (): HTMLButtonElement =>
    screen.getByRole('button', { name: /SYNC/ }) as HTMLButtonElement;
  return { frame, syncCalls, handshake, flush, syncButton };
}

async function armAndStart(h: Harness): Promise<void> {
  await act(async () => {
    fireEvent.click(h.syncButton()); // arm
  });
  await act(async () => {
    fireEvent.click(h.syncButton()); // confirm → arranger_push
  });
  await h.flush();
}

describe('ArrangerPanel sync-state handoff', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    window.localStorage.setItem('sas.arranger.url', ARRANGER_URL);
    getToken = jest.fn().mockResolvedValue({ success: true, token: 'header.payload.sig' });
    jobStatus = { status: 'running', progressMessage: 'rendering 1/12 layers' };
    pushResult = { success: true, changes: { jobId: 'job-1' } };
    statusResult = STATUS_NEVER_PUSHED_ERROR;
    mockElectronAPI();
  });

  afterEach(() => {
    jest.useRealTimers();
    window.localStorage.clear();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (window as any).electronAPI;
  });

  it('replies to the SPA token-request with the current (idle) phase, at the arranger origin', async () => {
    const h = await mountPanel();
    const before = h.syncCalls().length;
    await h.handshake();
    const calls = h.syncCalls();
    expect(calls.length).toBe(before + 1);
    expect(calls[calls.length - 1]).toEqual({
      payload: { type: 'sas-arranger:sync-state', phase: 'idle', message: null },
      targetOrigin: ARRANGER_ORIGIN,
    });
  });

  it('posts armed, then running with the progress text, then idle on completion', async () => {
    const h = await mountPanel();
    await h.handshake();
    const before = h.syncCalls().length;

    await act(async () => {
      fireEvent.click(h.syncButton());
    });
    expect(h.syncCalls().slice(before).map((c) => c.payload)).toEqual([
      { type: 'sas-arranger:sync-state', phase: 'armed', message: null },
    ]);

    await act(async () => {
      fireEvent.click(h.syncButton());
    });
    await h.flush();
    const phases = h.syncCalls().slice(before).map((c) => c.payload);
    expect(phases[phases.length - 1]).toEqual({
      type: 'sas-arranger:sync-state',
      phase: 'running',
      message: 'rendering…',
    });

    // First poll: progress text changes → one more post.
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    await h.flush();
    let latest = h.syncCalls()[h.syncCalls().length - 1].payload;
    expect(latest).toEqual({
      type: 'sas-arranger:sync-state',
      phase: 'running',
      message: 'rendering 1/12 layers',
    });

    // Second poll with IDENTICAL progress → no re-post.
    const countBeforeIdenticalPoll = h.syncCalls().length;
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    await h.flush();
    expect(h.syncCalls().length).toBe(countBeforeIdenticalPoll);

    // Completion → idle.
    jobStatus = { status: 'completed' };
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    await h.flush();
    latest = h.syncCalls()[h.syncCalls().length - 1].payload;
    expect(latest).toEqual({ type: 'sas-arranger:sync-state', phase: 'idle', message: null });
  });

  it('posts blocked with the reason when the push is refused during playback', async () => {
    pushResult = { success: false, error: 'playback_active' };
    const h = await mountPanel();
    await h.handshake();
    await armAndStart(h);
    const latest = h.syncCalls()[h.syncCalls().length - 1].payload;
    expect(latest).toEqual({
      type: 'sas-arranger:sync-state',
      phase: 'blocked',
      message: 'Stop playback first — pushing locks the decks.',
    });
  });

  it('shows a spinner + aria-busy on the SYNC button only while running', async () => {
    const h = await mountPanel();
    await h.handshake();
    expect(screen.queryByTestId('sync-spinner')).toBeNull();
    expect(h.syncButton().getAttribute('aria-busy')).toBe('false');

    await armAndStart(h);
    expect(screen.getByTestId('sync-spinner')).toBeTruthy();
    expect(h.syncButton().getAttribute('aria-busy')).toBe('true');
    expect(h.syncButton().disabled).toBe(true);
    expect(h.syncButton().textContent).toContain('SYNCING…');

    jobStatus = { status: 'completed' };
    await act(async () => {
      jest.advanceTimersByTime(3_000);
    });
    await h.flush();
    expect(screen.queryByTestId('sync-spinner')).toBeNull();
    expect(h.syncButton().getAttribute('aria-busy')).toBe('false');
  });
});

describe('ArrangerPanel never-pushed classification', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    window.localStorage.setItem('sas.arranger.url', ARRANGER_URL);
    getToken = jest.fn().mockResolvedValue({ success: true, token: 'header.payload.sig' });
    jobStatus = { status: 'running', progressMessage: 'rendering…' };
    pushResult = { success: true, changes: { jobId: 'job-1' } };
    mockElectronAPI();
  });

  afterEach(() => {
    jest.useRealTimers();
    window.localStorage.clear();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    delete (window as any).electronAPI;
  });

  it.each([
    ['error envelope (no cloud row)', STATUS_NEVER_PUSHED_ERROR],
    ['success envelope with state never_pushed (row, no bundle)', STATUS_NEVER_PUSHED_SUCCESS],
  ])('%s → SYNC enabled and the header says "not on the cloud yet"', async (_label, result) => {
    statusResult = result;
    const h = await mountPanel();
    await h.handshake();
    expect(h.syncButton().disabled).toBe(false);
    expect(h.syncButton().textContent).toBe('SYNC');
    expect(screen.getByTitle('not on the cloud yet')).toBeTruthy();
    expect(screen.queryByText('never_pushed')).toBeNull();
  });

  it('success envelope never_pushed: the two-press SYNC actually starts a push', async () => {
    statusResult = STATUS_NEVER_PUSHED_SUCCESS;
    const h = await mountPanel();
    await h.handshake();
    await armAndStart(h);
    expect(execute).toHaveBeenCalledWith('arranger_push', {});
    expect(h.syncButton().textContent).toContain('SYNCING…');
  });
});
