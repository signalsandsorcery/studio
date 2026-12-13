/**
 * Coverage for the AudioMethods.getAllTrackLevels bridge mixin — the batch
 * per-track meter read that drives the GUI strip meters.
 *
 * The hard constraint for this feature is "playback ALWAYS wins over the GUI;
 * no backed-up engine." That is enforced by routing the read through
 * callCoalescedRead (NOT the uncoalesced callMethod, which is the
 * getMusicalPosition anti-pattern). These tests pin that contract: the method
 * targets audio.getAllMeterLevels and concurrent polls collapse to a single
 * in-flight request, so a stalled engine yields a stale meter, never a backlog.
 */
import { EngineClientCore } from '../engine-client-core';
import { AudioMethods } from '../engine-mixins/audio';
import type { BridgeResult } from '../bridge-interface';

type TrackLevelsResult = {
  tracks: Array<{ trackId: string; peakDb: number; clipped: boolean }>;
};

/**
 * Apply the real AudioMethods mixin onto the real core, then replace the
 * socket-backed callMethod with a manually resolvable stub so we can observe
 * exactly how many underlying requests the coalescing layer issues.
 */
class TestAudioEngine extends AudioMethods(EngineClientCore) {
  public callMethodCalls: string[] = [];
  private gates: Array<(v: BridgeResult<unknown>) => void> = [];

  protected async callMethod<T>(
    method: string,
    _params: Record<string, unknown> = {},
    _retryCount = 0
  ): Promise<BridgeResult<T>> {
    this.callMethodCalls.push(method);
    return new Promise<BridgeResult<T>>((resolve) => {
      this.gates.push(resolve as (v: BridgeResult<unknown>) => void);
    });
  }

  resolveNext(value: BridgeResult<unknown>): void {
    const g = this.gates.shift();
    if (!g) throw new Error('no pending callMethod to resolve');
    g(value);
  }

  get pendingCount(): number {
    return this.gates.length;
  }
}

describe('AudioMethods.getAllTrackLevels', () => {
  it('targets audio.getAllMeterLevels and coalesces concurrent polls into one request', async () => {
    const eng = new TestAudioEngine();

    // Three panels poll at the same tick (synth + drum + loops, say).
    const p1 = eng.getAllTrackLevels();
    const p2 = eng.getAllTrackLevels();
    const p3 = eng.getAllTrackLevels();

    // Coalesced: one underlying request, on the correct engine method.
    expect(eng.callMethodCalls).toEqual(['audio.getAllMeterLevels']);
    expect(eng.pendingCount).toBe(1);

    const payload: BridgeResult<TrackLevelsResult> = {
      ok: true,
      data: {
        tracks: [
          { trackId: '1025', peakDb: -12.5, clipped: false },
          { trackId: '1031', peakDb: -3.1, clipped: true },
        ],
      },
    };
    eng.resolveNext(payload);

    // All three callers get the same snapshot, shape preserved.
    await expect(p1).resolves.toEqual(payload);
    await expect(p2).resolves.toEqual(payload);
    await expect(p3).resolves.toEqual(payload);
  });

  it('serves the last snapshot instantly while a fresh probe is in flight (the stall case)', async () => {
    const eng = new TestAudioEngine();

    // Prime the cache.
    const first = eng.getAllTrackLevels();
    eng.resolveNext({ ok: true, data: { tracks: [{ trackId: '1', peakDb: -20, clipped: false }] } });
    await first;
    expect(eng.callMethodCalls).toHaveLength(1);

    // A new probe goes out, but the engine never answers (message thread stalled
    // inside a plugin preset load). Further polls must NOT queue behind it.
    const stalled = eng.getAllTrackLevels();
    expect(eng.callMethodCalls).toHaveLength(2);
    expect(eng.pendingCount).toBe(1);

    await expect(eng.getAllTrackLevels()).resolves.toEqual({
      ok: true,
      data: { tracks: [{ trackId: '1', peakDb: -20, clipped: false }] },
    });
    // No new request issued during the stall — the backlog cannot form.
    expect(eng.callMethodCalls).toHaveLength(2);

    // Engine finally answers; the cache moves forward.
    eng.resolveNext({ ok: true, data: { tracks: [{ trackId: '1', peakDb: -6, clipped: false }] } });
    await expect(stalled).resolves.toEqual({
      ok: true,
      data: { tracks: [{ trackId: '1', peakDb: -6, clipped: false }] },
    });
  });
});
