/**
 * panel-bus-level-stream — refcounted enable/disable of the engine's batched
 * panelBusLevels broadcast. The producer must be ON exactly while
 * (subscribed meters > 0) AND (main window visible), and must be re-asserted
 * after an engine restart (projectLoaded) because a fresh engine boots with
 * streaming disabled.
 */

type EngineEventListener = (event: { eventName: string; params: Record<string, unknown> }) => void;

const setStreamingMock = jest.fn<Promise<{ ok: boolean; errorCode?: string }>, [boolean, number?]>();
const engineEventListeners = new Set<EngineEventListener>();

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: async (): Promise<unknown> => ({
    setPanelBusLevelStreaming: setStreamingMock,
  }),
  onSharedEngineEvent: (listener: EngineEventListener): (() => void) => {
    engineEventListeners.add(listener);
    return () => engineEventListeners.delete(listener);
  },
}));

import {
  __resetPanelBusLevelStreamForTests,
  acquirePanelBusLevelStream,
  wirePanelBusStreamWindow,
} from '../panel-bus-level-stream';
import type { BrowserWindow } from 'electron';

async function settle(): Promise<void> {
  // The sync loop awaits the engine call twice per transition worst-case.
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function emitEngineEvent(eventName: string): void {
  for (const listener of engineEventListeners) listener({ eventName, params: {} });
}

interface FakeWindow {
  win: BrowserWindow;
  fire: (event: string) => void;
  setVisible: (visible: boolean) => void;
}

function mkWindow(initiallyVisible = true): FakeWindow {
  const handlers = new Map<string, Array<() => void>>();
  let visible = initiallyVisible;
  const win = {
    isVisible: () => visible,
    isMinimized: () => false,
    on: (event: string, handler: () => void): void => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
  } as unknown as BrowserWindow;
  return {
    win,
    fire: (event: string): void => {
      for (const handler of handlers.get(event) ?? []) handler();
    },
    setVisible: (v: boolean): void => {
      visible = v;
    },
  };
}

beforeEach(() => {
  __resetPanelBusLevelStreamForTests();
  engineEventListeners.clear();
  setStreamingMock.mockReset();
  setStreamingMock.mockResolvedValue({ ok: true });
});

describe('refcounting', () => {
  it('first acquire enables the engine stream; further acquires are no-ops', async () => {
    acquirePanelBusLevelStream();
    await settle();
    expect(setStreamingMock).toHaveBeenCalledTimes(1);
    expect(setStreamingMock).toHaveBeenLastCalledWith(true);

    acquirePanelBusLevelStream();
    await settle();
    expect(setStreamingMock).toHaveBeenCalledTimes(1);
  });

  it('only the LAST release disables', async () => {
    const releaseA = acquirePanelBusLevelStream();
    const releaseB = acquirePanelBusLevelStream();
    await settle();
    setStreamingMock.mockClear();

    releaseA();
    await settle();
    expect(setStreamingMock).not.toHaveBeenCalled();

    releaseB();
    await settle();
    expect(setStreamingMock).toHaveBeenCalledTimes(1);
    expect(setStreamingMock).toHaveBeenLastCalledWith(false);
  });

  it('release is idempotent — double-release cannot underflow the count', async () => {
    const releaseA = acquirePanelBusLevelStream();
    await settle();
    releaseA();
    releaseA();
    await settle();
    setStreamingMock.mockClear();

    // A fresh acquire must re-enable (count is 0, not -1).
    acquirePanelBusLevelStream();
    await settle();
    expect(setStreamingMock).toHaveBeenLastCalledWith(true);
  });
});

describe('window visibility gate', () => {
  it('hide pauses the stream without touching the refcount; show resumes', async () => {
    const { win, fire } = mkWindow();
    wirePanelBusStreamWindow(win);
    acquirePanelBusLevelStream();
    await settle();
    expect(setStreamingMock).toHaveBeenLastCalledWith(true);

    fire('hide');
    await settle();
    expect(setStreamingMock).toHaveBeenLastCalledWith(false);

    fire('show');
    await settle();
    expect(setStreamingMock).toHaveBeenLastCalledWith(true);
  });

  it('acquiring while hidden does not enable until the window shows', async () => {
    const fake = mkWindow(false);
    wirePanelBusStreamWindow(fake.win);
    acquirePanelBusLevelStream();
    await settle();
    expect(setStreamingMock).not.toHaveBeenCalledWith(true);

    fake.setVisible(true);
    fake.fire('show');
    await settle();
    expect(setStreamingMock).toHaveBeenLastCalledWith(true);
  });
});

describe('engine restart re-assert', () => {
  it('projectLoaded re-sends the desired state (a fresh engine boots with streaming off)', async () => {
    acquirePanelBusLevelStream();
    await settle();
    setStreamingMock.mockClear();

    emitEngineEvent('projectLoaded');
    await settle();
    expect(setStreamingMock).toHaveBeenCalledTimes(1);
    expect(setStreamingMock).toHaveBeenLastCalledWith(true);
  });

  it('projectLoaded with zero subscribers does not enable anything', async () => {
    const release = acquirePanelBusLevelStream();
    await settle();
    release();
    await settle();
    setStreamingMock.mockClear();

    emitEngineEvent('projectLoaded');
    await settle();
    // Desired state is "disabled" and a fresh engine is already disabled —
    // but state is unknown after restart, so one explicit false is fine.
    for (const call of setStreamingMock.mock.calls) {
      expect(call[0]).toBe(false);
    }
  });

  describe('a failed switch-on is tried again', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it('after a second, then after two, until the engine takes it, and not after that', async () => {
      setStreamingMock.mockRejectedValueOnce(new Error('timed out')).mockResolvedValueOnce({ ok: false });
      acquirePanelBusLevelStream();
      await settle();
      expect(setStreamingMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(999);
      expect(setStreamingMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(setStreamingMock).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(setStreamingMock).toHaveBeenCalledTimes(3);
      expect(setStreamingMock).toHaveBeenLastCalledWith(true);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(setStreamingMock).toHaveBeenCalledTimes(3);
    });

    it('not when the last meter has gone, nor on an engine without the stream', async () => {
      setStreamingMock.mockRejectedValueOnce(new Error('timed out'));
      const release = acquirePanelBusLevelStream();
      await settle();
      release();
      await settle();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(setStreamingMock.mock.calls.filter(([on]) => on)).toHaveLength(1);

      setStreamingMock.mockReset().mockResolvedValue({ ok: false, errorCode: 'METHOD_NOT_FOUND' });
      acquirePanelBusLevelStream();
      await settle();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(setStreamingMock).toHaveBeenCalledTimes(1);
    });
  });

  it('an engine failure leaves state unknown so the next transition retries', async () => {
    setStreamingMock.mockRejectedValueOnce(new Error('engine down'));
    acquirePanelBusLevelStream();
    await settle();

    setStreamingMock.mockClear();
    setStreamingMock.mockResolvedValue({ ok: true });
    acquirePanelBusLevelStream();
    await settle();
    expect(setStreamingMock).toHaveBeenLastCalledWith(true);
  });
});
