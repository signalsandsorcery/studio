/**
 * Coverage for the live transport-state routing (plugin-editor message-thread
 * isolation, Tier 2 — keep the playhead moving during a stall).
 *
 * The renderer's display poll must hit `transport.getStateLive` (answered off
 * the engine's reader thread from the audio-thread playhead, so it stays live
 * during a plugin stall), while control-flow callers keep using the
 * authoritative `transport.getState`. This pins that contract so a refactor
 * can't silently revert the display poll to the freezable path.
 */
import { EngineClient } from '../engine-client';
import type { BridgeResult } from '../bridge-interface';

class MethodSpyEngine extends EngineClient {
  public calls: string[] = [];

  protected async callMethod<T>(method: string): Promise<BridgeResult<T>> {
    this.calls.push(method);
    return { ok: true, data: { isPlaying: false, position: 0, bpm: 120 } as unknown as T };
  }
}

describe('transport live-state routing', () => {
  it('routes the live display poll to transport.getStateLive', async () => {
    const eng = new MethodSpyEngine();
    const res = await eng.transportGetStateLive();
    expect(res.ok).toBe(true);
    expect(eng.calls).toContain('transport.getStateLive');
    expect(eng.calls).not.toContain('transport.getState');
  });

  it('keeps the authoritative transport.getState for control-flow callers', async () => {
    const eng = new MethodSpyEngine();
    await eng.transportGetState();
    expect(eng.calls).toEqual(['transport.getState']);
  });
});
