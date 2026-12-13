/**
 * S-663: the renderer re-reads an unsettled engine status within seconds (not at the next 30 s poll), and leaves a
 * settled one to the regular poll.
 */
import { engineStatusRecheckDelayMs, ENGINE_STATUS_RECHECK_MS, sameEngineStatusFields } from '../engine-status-recheck';

describe('S-663 engineStatusRecheckDelayMs', () => {
  it('re-reads a start or swap in flight soon', () => {
    expect(engineStatusRecheckDelayMs('starting')).toBe(ENGINE_STATUS_RECHECK_MS);
  });

  it('re-reads an error soon (a transient miss clears; a real failure keeps answering error)', () => {
    expect(engineStatusRecheckDelayMs('error')).toBe(ENGINE_STATUS_RECHECK_MS);
  });

  it('leaves settled statuses to the 30 s poll', () => {
    expect(engineStatusRecheckDelayMs('running')).toBeNull();
    expect(engineStatusRecheckDelayMs('stopped')).toBeNull();
    expect(engineStatusRecheckDelayMs('checking')).toBeNull();
  });

  it('re-reads well inside the 30 s poll', () => {
    expect(ENGINE_STATUS_RECHECK_MS).toBeLessThan(30_000);
  });
});

describe('S-663 NIT 2 sameEngineStatusFields', () => {
  it('equal reads are the same (the previous state object is kept)', () => {
    expect(sameEngineStatusFields({ status: 'error', error: 'x', port: 9998 }, { status: 'error', error: 'x', port: 9998 })).toBe(true);
  });

  it('any changed field is a change', () => {
    const base = { status: 'running' as const, pid: 1, port: 9998, version: '1', error: undefined };
    expect(sameEngineStatusFields(base, { ...base, status: 'error' })).toBe(false);
    expect(sameEngineStatusFields(base, { ...base, pid: 2 })).toBe(false);
    expect(sameEngineStatusFields(base, { ...base, port: 9999 })).toBe(false);
    expect(sameEngineStatusFields(base, { ...base, version: '2' })).toBe(false);
    expect(sameEngineStatusFields(base, { ...base, error: 'degraded' })).toBe(false);
  });
});
