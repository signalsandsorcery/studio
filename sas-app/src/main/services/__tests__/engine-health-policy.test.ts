import {
  evaluateEngineHealth,
  STALL_WARN_MS,
  STALL_RESTART_MS,
} from '../engine-health-policy';

/**
 * Regression context (2026-06-12, "Diva kills"): u-he Diva's preset scans
 * block the engine's message thread for 13-30+ seconds. The old watchdog
 * treated any unanswered ping as death and SIGKILLed a healthy engine
 * after 30s. With ping now answered from the engine's reader thread plus
 * a stall metric, the policy must keep busy engines alive, restart truly
 * dead processes, and restart wedged-forever message threads.
 */
describe('evaluateEngineHealth', () => {
  const base = {
    consecutiveFailures: 0,
    failuresBeforeRestart: 3,
  };

  describe('alive engine', () => {
    it('is healthy with no stall', () => {
      expect(
        evaluateEngineHealth({ ...base, alive: true, messageThreadStallMs: 0 })
      ).toEqual({ kind: 'healthy' });
    });

    it('is healthy just below the warn threshold', () => {
      expect(
        evaluateEngineHealth({ ...base, alive: true, messageThreadStallMs: STALL_WARN_MS - 1 })
      ).toEqual({ kind: 'healthy' });
    });

    it('reports busy (NOT restart) for a Diva-scale stall', () => {
      // Observed Diva preset-hierarchy scans: 13s and ~30s. Both killed
      // the engine under the old watchdog; both must read as busy now.
      for (const stallMs of [13_000, 30_000]) {
        expect(
          evaluateEngineHealth({ ...base, alive: true, messageThreadStallMs: stallMs })
        ).toEqual({ kind: 'busy', stallMs });
      }
    });

    it('reports busy at exactly the warn threshold', () => {
      expect(
        evaluateEngineHealth({ ...base, alive: true, messageThreadStallMs: STALL_WARN_MS })
      ).toEqual({ kind: 'busy', stallMs: STALL_WARN_MS });
    });

    it('escalates to stall-restart at the deadlock threshold', () => {
      expect(
        evaluateEngineHealth({ ...base, alive: true, messageThreadStallMs: STALL_RESTART_MS })
      ).toEqual({ kind: 'stall-restart', stallMs: STALL_RESTART_MS });
    });

    it('treats a missing stall field (older engine binary) as healthy', () => {
      expect(
        evaluateEngineHealth({ ...base, alive: true, messageThreadStallMs: null })
      ).toEqual({ kind: 'healthy' });
    });

    it('honors custom thresholds', () => {
      expect(
        evaluateEngineHealth({
          ...base,
          alive: true,
          messageThreadStallMs: 600,
          stallWarnMs: 500,
          stallRestartMs: 1000,
        })
      ).toEqual({ kind: 'busy', stallMs: 600 });
      expect(
        evaluateEngineHealth({
          ...base,
          alive: true,
          messageThreadStallMs: 1200,
          stallWarnMs: 500,
          stallRestartMs: 1000,
        })
      ).toEqual({ kind: 'stall-restart', stallMs: 1200 });
    });
  });

  describe('unreachable engine', () => {
    it('counts a strike below the failure threshold', () => {
      expect(
        evaluateEngineHealth({
          ...base,
          alive: false,
          messageThreadStallMs: null,
          consecutiveFailures: 0,
        })
      ).toEqual({ kind: 'strike', consecutiveFailures: 1 });

      expect(
        evaluateEngineHealth({
          ...base,
          alive: false,
          messageThreadStallMs: null,
          consecutiveFailures: 1,
        })
      ).toEqual({ kind: 'strike', consecutiveFailures: 2 });
    });

    it('restarts on the third consecutive failure', () => {
      expect(
        evaluateEngineHealth({
          ...base,
          alive: false,
          messageThreadStallMs: null,
          consecutiveFailures: 2,
        })
      ).toEqual({ kind: 'failure-restart' });
    });

    it('ignores stall data when the ping itself failed', () => {
      // A stale stall figure must not mask process death.
      expect(
        evaluateEngineHealth({
          ...base,
          alive: false,
          messageThreadStallMs: 5,
          consecutiveFailures: 2,
        })
      ).toEqual({ kind: 'failure-restart' });
    });
  });

  describe('threshold sanity', () => {
    it('warn threshold sits above health-check cadence, below restart threshold', () => {
      // 10s cadence: a single busy tick should be reportable...
      expect(STALL_WARN_MS).toBeGreaterThanOrEqual(10_000);
      // ...and the deadlock threshold must comfortably exceed the longest
      // legitimate plugin operation observed (~30s Diva scan).
      expect(STALL_RESTART_MS).toBeGreaterThanOrEqual(60_000);
      expect(STALL_RESTART_MS).toBeGreaterThan(STALL_WARN_MS);
    });
  });
});
