import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { makeRendererLossStop } from '../renderer-loss-stop';

function engine() {
  return {
    isConnected: () => true,
    transportStop: jest.fn(async (): Promise<{ ok: boolean }> => ({ ok: true })),
    deckStopAll: jest.fn(async () => ({ ok: true })),
    performanceDeckStopAndReset: jest.fn(async () => ({ ok: true, data: { success: true } })),
    arrangementStop: jest.fn(async () => ({ ok: true, data: { playing: false as const, positionSeconds: 7 } })),
  };
}

describe('renderer loss stop requests', () => {
  afterEach(() => { jest.useRealTimers(); });

  it('does not let a slow transport block the other stops or mistake a timeout for settlement', async () => {
    jest.useFakeTimers();
    const link = engine();
    let release!: (value: { ok: boolean }) => void;
    link.transportStop.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const owner = {};
    const stop = makeRendererLossStop(() => link, 50);
    const job = stop(owner);
    expect(stop(owner)).toBe(job);
    await jest.advanceTimersByTimeAsync(50);
    const report = await job.report;
    expect(report).toEqual({ transport: 'timeout', decks: 'ack', performance: 'ack', arrangement: 'ack' });
    expect(stop(owner)).toBe(job);
    release({ ok: true });
    expect((await job.settled).transport).toBe('ack');
    expect(report.transport).toBe('timeout');
    expect(Object.isFrozen(report)).toBe(true);
    expect(link.transportStop).toHaveBeenCalledTimes(1);
    expect(link.arrangementStop).toHaveBeenCalledWith();
  });

  it('contains thrown and rejected requests and distinguishes negative payloads', async () => {
    const link = engine();
    link.transportStop.mockImplementation(() => { throw Error('transport'); });
    link.deckStopAll.mockRejectedValue(Error('deck'));
    link.performanceDeckStopAndReset.mockResolvedValue({ ok: true, data: { success: false } });
    const job = makeRendererLossStop(() => link, 100)({});
    expect(await job.report).toEqual({
      transport: 'rejected', decks: 'rejected', performance: 'refused', arrangement: 'ack',
    });
  });

  it('handles reentrancy and independently owns the next document', async () => {
    const link = engine();
    const owner = {};
    const stop = makeRendererLossStop(() => link, 100);
    const job = stop(owner);
    let duplicate: unknown;
    link.transportStop.mockImplementationOnce(async () => { duplicate = stop(owner); return { ok: false }; });
    expect((await job.settled).transport).toBe('refused');
    expect(duplicate).toBe(job);
    await stop({}).settled;
    expect(link.deckStopAll).toHaveBeenCalledTimes(2);
  });

  it('reports disconnected and missing links without issuing RPCs', async () => {
    const link = engine();
    link.isConnected = () => false;
    for (const peek of [() => null, () => link, () => { throw Error('peek'); }]) {
      const job = makeRendererLossStop(peek, 100)({});
      expect(Object.values(await job.report)).toEqual(Array(4).fill('unavailable'));
    }
    expect(link.deckStopAll).not.toHaveBeenCalled();
  });

  it('requires explicit confirmation for performance and arrangement', async () => {
    const link = { ...engine(), arrangementStop: async () => ({ ok: true }),
      performanceDeckStopAndReset: async () => ({ ok: true }) };
    const job = makeRendererLossStop(() => link, 100)({});
    expect(await job.report).toMatchObject({ performance: 'invalid', arrangement: 'invalid' });
  });
});
