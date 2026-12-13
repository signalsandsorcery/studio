/**
 * Coverage for EngineClientCore.callCoalescedRead — the coalescing layer
 * that keeps high-frequency telemetry polls (transport state, input meters,
 * perf metrics) from piling up behind a stalled engine message thread.
 *
 * Regression context: a third-party plugin editor (Surge XT / Serum / u-he
 * Diva) loading a preset blocks the engine's message thread for tens of
 * seconds. Without coalescing, the renderer's ~30Hz pollers queued hundreds of
 * requests that all timed out, and the app appeared frozen for ~1 minute. With
 * coalescing, at most ONE probe per method is ever outstanding and pollers get
 * the last good value immediately, so the backlog can't form.
 */
import { EngineClientCore } from '../engine-client-core';
import { PerformanceRenderMethods } from '../engine-mixins/performance-render';
import type { BridgeResult } from '../bridge-interface';

/**
 * Test harness: replaces the real socket-backed callMethod with a manually
 * resolvable stub so we can hold a probe "in flight" (simulating a stalled
 * engine) and observe exactly how many underlying requests are issued.
 */
class TestEngine extends EngineClientCore {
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

  /** Resolve the oldest still-pending underlying callMethod (FIFO). */
  resolveNext(value: BridgeResult<unknown>): void {
    const g = this.gates.shift();
    if (!g) throw new Error('no pending callMethod to resolve');
    g(value);
  }

  get pendingCount(): number {
    return this.gates.length;
  }

  read<T>(method: string): Promise<BridgeResult<T>> {
    return this.callCoalescedRead<T>(method);
  }
}

describe('callCoalescedRead', () => {
  it('issues a single underlying request when callers race before anything is cached', async () => {
    const eng = new TestEngine();

    const p1 = eng.read<{ n: number }>('transport.getState');
    const p2 = eng.read<{ n: number }>('transport.getState');
    const p3 = eng.read<{ n: number }>('transport.getState');

    // Three callers, one request.
    expect(eng.callMethodCalls).toEqual(['transport.getState']);
    expect(eng.pendingCount).toBe(1);

    eng.resolveNext({ ok: true, data: { n: 1 } });

    await expect(p1).resolves.toEqual({ ok: true, data: { n: 1 } });
    await expect(p2).resolves.toEqual({ ok: true, data: { n: 1 } });
    await expect(p3).resolves.toEqual({ ok: true, data: { n: 1 } });
  });

  it('serves the last value instantly while a fresh probe is in flight (the stall case)', async () => {
    const eng = new TestEngine();

    // Prime the cache with one good value.
    const first = eng.read<{ n: number }>('audio.getInputLevel');
    eng.resolveNext({ ok: true, data: { n: 1 } });
    await first;
    expect(eng.callMethodCalls).toHaveLength(1);

    // A new probe goes out but the "engine" never answers (stalled).
    const stalled = eng.read<{ n: number }>('audio.getInputLevel');
    expect(eng.callMethodCalls).toHaveLength(2);
    expect(eng.pendingCount).toBe(1);

    // Every poll during the stall resolves immediately to the last value and
    // issues NO new request — this is what stops the backlog forming.
    await expect(eng.read('audio.getInputLevel')).resolves.toEqual({ ok: true, data: { n: 1 } });
    await expect(eng.read('audio.getInputLevel')).resolves.toEqual({ ok: true, data: { n: 1 } });
    expect(eng.callMethodCalls).toHaveLength(2);

    // When the engine finally answers, the cache moves forward.
    eng.resolveNext({ ok: true, data: { n: 2 } });
    await expect(stalled).resolves.toEqual({ ok: true, data: { n: 2 } });
  });

  it('keys coalescing by method so different reads stay independent', async () => {
    const eng = new TestEngine();

    const a = eng.read<string>('transport.getState');
    const b = eng.read<string>('audio.getInputLevel');

    expect(eng.callMethodCalls).toEqual(['transport.getState', 'audio.getInputLevel']);
    expect(eng.pendingCount).toBe(2);

    eng.resolveNext({ ok: true, data: 'a' });
    eng.resolveNext({ ok: true, data: 'b' });

    await expect(a).resolves.toEqual({ ok: true, data: 'a' });
    await expect(b).resolves.toEqual({ ok: true, data: 'b' });
  });

  it('does not cache failures and re-probes on the next poll', async () => {
    const eng = new TestEngine();

    const p = eng.read('engine.getPerformanceMetrics');
    eng.resolveNext({ ok: false, error: 'Request timeout: engine.getPerformanceMetrics' });
    await expect(p).resolves.toEqual({ ok: false, error: 'Request timeout: engine.getPerformanceMetrics' });

    // The failed probe cleared in-flight and was not cached, so the next poll
    // issues a fresh request rather than serving a stale failure.
    const p2 = eng.read('engine.getPerformanceMetrics');
    expect(eng.callMethodCalls).toHaveLength(2);
    expect(eng.pendingCount).toBe(1);

    eng.resolveNext({ ok: true, data: { cpu: 5 } });
    await expect(p2).resolves.toEqual({ ok: true, data: { cpu: 5 } });
  });
});

/**
 * The renderer's hottest performance-deck pollers — the 100ms musical-position
 * countdown (PerformanceStackContext) and the 200ms loop-b sync — go through
 * dedicated *Polled wrappers so they coalesce during a plugin-editor stall.
 * These guard that the wrappers route through callCoalescedRead (the *fresh*
 * performanceDeckGetState/getMusicalPosition stay uncoalesced for control flow).
 */
class PerfCoreStub extends EngineClientCore {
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

const PerfEngine = PerformanceRenderMethods(PerfCoreStub);

describe('performance-deck polled wrappers', () => {
  it('performanceDeckGetMusicalPositionPolled coalesces under a stall (the 100ms flood)', async () => {
    const eng = new PerfEngine();

    // Prime the cache, then stall the next probe.
    const first = eng.performanceDeckGetMusicalPositionPolled();
    eng.resolveNext({ ok: true, data: { bar: 1, beat: 1 } });
    await first;
    expect(eng.callMethodCalls).toEqual(['performanceDeck.getMusicalPosition']);

    // Probe stalls (engine wedged); 50 ticks fire while it's in flight.
    const stalled = eng.performanceDeckGetMusicalPositionPolled();
    for (let i = 0; i < 50; i++) {
      await expect(eng.performanceDeckGetMusicalPositionPolled()).resolves.toEqual({
        ok: true,
        data: { bar: 1, beat: 1 },
      });
    }
    // 50 polls during the stall issued ZERO new requests — backlog can't form.
    expect(eng.callMethodCalls).toEqual([
      'performanceDeck.getMusicalPosition',
      'performanceDeck.getMusicalPosition',
    ]);
    expect(eng.pendingCount).toBe(1);

    eng.resolveNext({ ok: true, data: { bar: 2, beat: 3 } });
    await expect(stalled).resolves.toEqual({ ok: true, data: { bar: 2, beat: 3 } });
  });

  it('performanceDeckGetStatePolled coalesces, while performanceDeckGetState stays fresh', async () => {
    const eng = new PerfEngine();

    // Polled wrapper coalesces: three racing callers, one request.
    const a = eng.performanceDeckGetStatePolled();
    const b = eng.performanceDeckGetStatePolled();
    const c = eng.performanceDeckGetStatePolled();
    expect(eng.callMethodCalls).toEqual(['performanceDeck.getState']);
    expect(eng.pendingCount).toBe(1);
    eng.resolveNext({ ok: true, data: { isPlaying: true } });
    await Promise.all([a, b, c]);

    // The fresh control-flow read is NOT coalesced: each call hits the engine.
    eng.performanceDeckGetState();
    eng.performanceDeckGetState();
    expect(eng.callMethodCalls).toEqual([
      'performanceDeck.getState',
      'performanceDeck.getState',
      'performanceDeck.getState',
    ]);
    expect(eng.pendingCount).toBe(2);
  });
});
