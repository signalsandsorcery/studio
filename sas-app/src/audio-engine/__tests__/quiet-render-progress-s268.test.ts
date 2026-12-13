/**
 * @jest-environment node
 *
 * S-268 — arrangementRenderProgress arrives at 10 Hz for a whole render (the engine caps it at
 * 100 ms). The bridge never logs it per event (a 48 s desktop master logged ~480 five-line
 * objects), yet every listener — the arrangement runtime's render jobs — still hears each one.
 */
import { EngineClient } from '../engine-client';
import type { EngineEvent } from '../engine-client';

type Reader = { handleData(b: Buffer): void };
const line = (eventName: string, params: Record<string, unknown>): Buffer =>
  Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: `event.${eventName}`, params })}\n`);

describe('render progress: delivered, never logged', () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => log.mockRestore());

  it('every progress event reaches the listeners; none is logged', () => {
    const eng = new EngineClient();
    const got: EngineEvent[] = [];
    eng.onEvent((e: EngineEvent) => got.push(e));
    log.mockClear();
    for (let i = 0; i < 20; i++) {
      (eng as unknown as Reader).handleData(line('arrangementRenderProgress', { jobId: 'arr-render-8', output: 0, outputs: 1, progress: i / 20 }));
    }
    expect(got.map((e) => e.eventName)).toEqual(Array(20).fill('arrangementRenderProgress'));
    expect(log.mock.calls.filter((c) => String(c[0]).includes('Received event'))).toHaveLength(0);
  });

  it('the completion is still logged (one line per render)', () => {
    const eng = new EngineClient();
    eng.onEvent(() => undefined);
    log.mockClear();
    (eng as unknown as Reader).handleData(
      line('arrangementRenderComplete', { jobId: 'arr-render-8', status: 'done', results: [], errorCode: null, error: null, renderMs: 48306 })
    );
    expect(log.mock.calls.filter((c) => String(c[0]).includes('Received event: arrangementRenderComplete'))).toHaveLength(1);
  });
});
