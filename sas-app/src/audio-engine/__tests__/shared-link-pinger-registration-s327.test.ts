/**
 * S-327: loading the engine client registers the shared-link pinger. With no live shared connection —
 * and never through a test override — it answers `no-link`, so AudioEngineManager falls back to the
 * fresh-socket ping it always had. A peek: it never connects.
 */
import { describe, it, expect, afterEach } from '@jest/globals';

import { setSharedEngineOverride, type EngineClient } from '../engine-client';
import { pingOverSharedLink } from '../shared-link-ping';

afterEach(() => {
  setSharedEngineOverride(null);
});

describe('S-327: the registered shared-link pinger', () => {
  it('no shared connection: no-link', async () => {
    expect(await pingOverSharedLink(9998, 100)).toEqual({ kind: 'no-link' });
  });

  it('a test override is never pinged as the live engine', async () => {
    let pinged = false;
    const stub = {
      isConnected: (): boolean => true,
      enginePort: (): number => 9998,
      pingLiveness: async (): Promise<never> => {
        pinged = true;
        throw new Error('the override must not be pinged');
      },
    } as unknown as EngineClient;
    setSharedEngineOverride(stub);

    expect(await pingOverSharedLink(9998, 100)).toEqual({ kind: 'no-link' });
    expect(pinged).toBe(false);
  });
});
