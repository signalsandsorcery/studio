/**
 * @jest-environment node
 *
 * S-485 round 3 (mutant M-c): the real link wiring behind `CoreProjectClient.onLinkRestored` (red team S1b). A heal
 * inside one engine client (`EngineClientCore.onLinkEstablished`) and a new shared instance
 * (`onSharedEngineConnected`) both reach the listener; unsubscribing removes only its own observer. No socket is
 * opened: the link callback is invoked directly.
 */
import { describe, it, expect } from '@jest/globals';

const mockConnectHooks: Array<(engine: unknown) => void> = [];
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('no engine in this test');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
  onSharedEngineConnected: jest.fn((hook: (engine: unknown) => void) => {
    mockConnectHooks.push(hook);
    return () => {
      mockConnectHooks.splice(mockConnectHooks.indexOf(hook), 1);
    };
  }),
}));

import { engineCoreProjectClient } from '../core-project-client';
import { EngineClientCore } from '../../../audio-engine/engine-client-core';

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A link established on an engine client (what `connect` runs once the socket is up). */
function linkEstablished(): void {
  const instance = new EngineClientCore({ enginePort: 1 });
  (instance as unknown as { onLinkEstablished(): void }).onLinkEstablished();
}

describe('engineCoreProjectClient().onLinkRestored', () => {
  it('a heal and a new shared instance both reach the listener; the unsubscribe removes only its own observer', async () => {
    const client = engineCoreProjectClient();
    let calls = 0;
    const off = client.onLinkRestored?.(() => {
      calls++;
    });
    expect(off).toBeDefined();
    await settle();
    linkEstablished();
    expect(calls).toBe(1);
    expect(mockConnectHooks).toHaveLength(1);
    mockConnectHooks[0]?.({});
    expect(calls).toBe(2);
    off?.();
    await settle();
    linkEstablished();
    expect(calls).toBe(2);
    expect(mockConnectHooks).toHaveLength(0);
  });

  it('a later subscriber keeps its observer when an earlier one unsubscribes', async () => {
    const client = engineCoreProjectClient();
    let first = 0;
    let second = 0;
    const offFirst = client.onLinkRestored?.(() => {
      first++;
    });
    await settle();
    const offSecond = client.onLinkRestored?.(() => {
      second++;
    });
    await settle();
    offFirst?.();
    await settle();
    linkEstablished();
    expect([first, second]).toEqual([0, 1]);
    offSecond?.();
    await settle();
  });

  it('with no observer installed a link runs nothing extra (the legacy path)', () => {
    EngineClientCore.setLinkObserver(null);
    expect(() => linkEstablished()).not.toThrow();
  });
});
