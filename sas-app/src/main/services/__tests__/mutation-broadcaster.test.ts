/**
 * Tests for the shared mutation-broadcast hook used by both
 * `/api/v1/execute` and `host.executeAppTool`. See `mutation-broadcaster.ts`
 * and C-1 / C-14 in `docs/chat-cli-architecture.md`.
 */

import {
  setMutationBroadcaster,
  broadcastMutation,
  getMutationSeq,
  _resetMutationBroadcasterForTests,
} from '../mutation-broadcaster';

describe('mutation-broadcaster', () => {
  beforeEach(() => {
    _resetMutationBroadcasterForTests();
  });

  it('no-ops when no broadcaster is wired', () => {
    // Pure absence of throws. The renderer-send happens via Electron IPC
    // which doesn't exist in jest; the guard is what makes that safe.
    expect(() => broadcastMutation('tool-executed', { foo: 1 })).not.toThrow();
  });

  it('fires the wired broadcaster with event + data', () => {
    const calls: Array<[string, unknown]> = [];
    setMutationBroadcaster((event, data) => calls.push([event, data]));
    broadcastMutation('tool-executed', { action: 'scene_create', result: { success: true } });
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('tool-executed');
    expect(calls[0][1]).toEqual({ action: 'scene_create', result: { success: true } });
  });

  it('clearing with null reverts to no-op state', () => {
    const fn = jest.fn();
    setMutationBroadcaster(fn);
    setMutationBroadcaster(null);
    broadcastMutation('tool-executed', { foo: 1 });
    expect(fn).not.toHaveBeenCalled();
  });

  it('swallows broadcaster throws — never propagates to the caller', () => {
    const errors: unknown[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      setMutationBroadcaster(() => {
        throw new Error('IPC dead');
      });
      // The broadcast MUST NOT throw — the caller (api-server, host) needs
      // to keep going after a broadcast failure.
      expect(() => broadcastMutation('tool-executed', {})).not.toThrow();
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      console.warn = originalWarn;
    }
  });

  it('fires the latest broadcaster (not stale ones)', () => {
    const first = jest.fn();
    const second = jest.fn();
    setMutationBroadcaster(first);
    setMutationBroadcaster(second);
    broadcastMutation('tool-executed', { x: 1 });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith('tool-executed', { x: 1 });
  });

  // -----------------------------------------------------------------------
  // C-5 / §2.6 mutation-seq follow-up — monotonic counter for cache-keying
  // -----------------------------------------------------------------------

  describe('getMutationSeq (cache-key counter)', () => {
    it('starts at 0 after reset', () => {
      expect(getMutationSeq()).toBe(0);
    });

    it('increments on every broadcastMutation call', () => {
      expect(getMutationSeq()).toBe(0);
      broadcastMutation('tool-executed', {});
      expect(getMutationSeq()).toBe(1);
      broadcastMutation('tool-executed', {});
      broadcastMutation('tool-executed', {});
      expect(getMutationSeq()).toBe(3);
    });

    it('increments even when no broadcaster is wired (headless / test mode)', () => {
      // No setMutationBroadcaster call — broadcaster is null.
      broadcastMutation('tool-executed', {});
      expect(getMutationSeq()).toBe(1);
    });

    it('counter snapshot taken inside a listener sees the post-bump value', () => {
      let observed = -1;
      setMutationBroadcaster(() => {
        observed = getMutationSeq();
      });
      broadcastMutation('tool-executed', {});
      // The bump happens BEFORE the broadcaster fires — listeners see the
      // new value. Ambient cache seq snapshots taken at the same instant
      // therefore reflect the just-occurred mutation.
      expect(observed).toBe(1);
    });

    it('still increments when the broadcaster throws', () => {
      const originalWarn = console.warn;
      console.warn = (): void => {};
      try {
        setMutationBroadcaster(() => {
          throw new Error('IPC dead');
        });
        broadcastMutation('tool-executed', {});
        expect(getMutationSeq()).toBe(1);
      } finally {
        console.warn = originalWarn;
      }
    });
  });
});
