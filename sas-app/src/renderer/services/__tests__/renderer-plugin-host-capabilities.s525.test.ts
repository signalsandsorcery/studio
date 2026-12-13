/**
 * S-525 (S-522 red team NIT-8): the renderer proxy's capability subscription is released. The bridge callback holds
 * the host only weakly; `disposeCapabilities` unsubscribes at once (and a later read subscribes afresh), and a
 * dropped host's unsubscribe runs through `releaseCapabilitySubscription`, which never throws.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MockFn = jest.Mock<(...args: any[]) => any>;

const mockInvoke = jest.fn() as MockFn;
const mockSubscribe = jest.fn() as MockFn;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(window as any).electronAPI = { pluginHost: { invoke: mockInvoke, subscribe: mockSubscribe } };

import { RendererPluginHost, releaseCapabilitySubscription } from '../renderer-plugin-host';

const PLUGIN = '@signalsandsorcery/drum-generator';
const CORE = { projectKind: 'core', unsupported: ['freezeTrack'], revision: 3 };
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('RendererPluginHost: the capability subscription is released (NIT-8)', () => {
  let unsubscribe: MockFn;
  beforeEach(() => {
    mockInvoke.mockReset();
    mockSubscribe.mockReset();
    unsubscribe = jest.fn() as MockFn;
    mockSubscribe.mockReturnValue(unsubscribe);
    mockInvoke.mockResolvedValue(CORE);
  });

  it('disposeCapabilities unsubscribes once and drops the listeners; a later read subscribes again', async () => {
    const host = new RendererPluginHost(PLUGIN);
    const seen: number[] = [];
    host.onHostCapabilitiesChanged((c) => seen.push(c.revision));
    await flush();
    expect(seen).toEqual([3]);
    host.disposeCapabilities();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    host.disposeCapabilities();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    const relay = mockSubscribe.mock.calls[0][2] as (...args: unknown[]) => void;
    // The old subscription's relay is ignored after the dispose.
    relay({ projectKind: 'legacy', unsupported: [], revision: 9 });
    expect(seen).toEqual([3]);
    expect(host.getHostCapabilities().revision).toBe(3);
    expect(mockSubscribe).toHaveBeenCalledTimes(2);
  });

  it('each host subscribes once however often it is read', async () => {
    const host = new RendererPluginHost(PLUGIN);
    host.isSupported('deckPlay');
    host.getHostCapabilities();
    host.onHostCapabilitiesChanged(() => undefined);
    await flush();
    expect(mockSubscribe).toHaveBeenCalledTimes(1);
  });

  it('a dropped host\'s release never throws (the window may be gone)', () => {
    expect(() =>
      releaseCapabilitySubscription(() => {
        throw new Error('no ipcRenderer');
      })
    ).not.toThrow();
    const ok = jest.fn();
    releaseCapabilitySubscription(ok);
    expect(ok).toHaveBeenCalledTimes(1);
  });
});
