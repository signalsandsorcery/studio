/**
 * Regression guard for the 2026-07-03 live-session wipe.
 *
 * EngineTestClient (src/__tests__/integration/core/) spawns its own engine. Two
 * properties keep it from ever attaching to a FOREIGN engine (in the worst
 * case, the running app's production engine, whose session the test setup
 * then wipes via track.deleteAll):
 *
 *   1. The test port range must stay far away from the production engine
 *      range (9998–10010, src/audio-engine/port-utils.ts).
 *   2. `assertPortFree` must reject when anything is already listening on
 *      the port the client is about to spawn an engine on.
 *
 * This file lives OUTSIDE src/__tests__/integration/core/ (which is
 * excluded from `npm test`) precisely so these guards run on every suite.
 */

import * as net from 'net';
import {
  assertPortFree,
  DEFAULT_TEST_PORT,
} from './integration/core/engine-test-client';

// Production engine port scan range from src/audio-engine/port-utils.ts
// (PREFERRED_PORT = 9998, PORT_RANGE_SIZE = 13 → 9998–10010). Kept literal
// here so a drift in either place fails this test.
const PRODUCTION_PORT_MIN = 9998;
const PRODUCTION_PORT_MAX = 10010;

/** Headroom above the default test port that a tier may walk onto. */
const TEST_PORT_ALLOCATION_HEADROOM = 100;

function listenOnEphemeralPort(): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        resolve({ server, port: address.port });
      } else {
        reject(new Error('Failed to obtain ephemeral port'));
      }
    });
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

describe('engine test client port safety', () => {
  it('keeps the whole test port allocation range clear of the production engine range', () => {
    const testRangeStart = DEFAULT_TEST_PORT;
    const testRangeEnd = DEFAULT_TEST_PORT + TEST_PORT_ALLOCATION_HEADROOM;

    const overlaps =
      testRangeStart <= PRODUCTION_PORT_MAX && testRangeEnd >= PRODUCTION_PORT_MIN;

    expect(overlaps).toBe(false);
    // The pre-fix value (9997) sat one increment below the production range;
    // pin the floor well above it so a future "tidy-up" cannot reintroduce it.
    expect(testRangeStart).toBeGreaterThan(PRODUCTION_PORT_MAX + 1000);
  });

  it('assertPortFree resolves when nothing is listening on the port', async () => {
    // Grab an OS-assigned port, then free it — nothing listens there anymore.
    const { server, port } = await listenOnEphemeralPort();
    await closeServer(server);

    await expect(assertPortFree(port)).resolves.toBeUndefined();
  });

  it('assertPortFree rejects when a listener already occupies the port', async () => {
    const { server, port } = await listenOnEphemeralPort();
    try {
      await expect(assertPortFree(port)).rejects.toThrow(/already in use/);
    } finally {
      await closeServer(server);
    }
  });
});
