/**
 * S-183: the two facts the health check consults before counting a missed ping — did the engine
 * send anything lately (the shared bridge notes every message), and did OUR event loop stall
 * (a blocked main process fires the ping's timer before it reads the pong).
 */
import { msSinceEngineMessage, noteEngineMessage, setEngineLivenessForTests, takeEventLoopStallMs } from '../engine-liveness';

afterEach(() => setEngineLivenessForTests(null));

describe('S-183: engine liveness', () => {
  it('no message yet → null; then the age of the last one', () => {
    let t = 1_000;
    setEngineLivenessForTests({ now: () => t });
    expect(msSinceEngineMessage()).toBeNull();
    noteEngineMessage();
    t += 1_500;
    expect(msSinceEngineMessage()).toBe(1_500);
    noteEngineMessage();
    t += 200;
    expect(msSinceEngineMessage()).toBe(200);
  });

  it('a blocked event loop reads as a stall since the last take, and the take resets it', async () => {
    expect(takeEventLoopStallMs()).toBe(0); // the first take arms the sampler
    await new Promise((r) => setTimeout(r, 250));
    const before = takeEventLoopStallMs();
    const until = Date.now() + 400;
    while (Date.now() < until) {
      /* block the loop, as a busy main process does */
    }
    await new Promise((r) => setTimeout(r, 150));
    const blocked = takeEventLoopStallMs();
    expect(blocked).toBeGreaterThanOrEqual(250);
    await new Promise((r) => setTimeout(r, 250));
    const after = takeEventLoopStallMs();
    // Loaded machines add their own lag; the block still stands out against the readings around it.
    expect(blocked).toBeGreaterThan(before + 150);
    expect(blocked).toBeGreaterThan(after + 150);
  });
});
