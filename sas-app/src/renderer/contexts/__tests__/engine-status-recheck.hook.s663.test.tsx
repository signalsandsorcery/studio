/**
 * S-663 (red team NITs 1-2): the ConnectionContext quick re-read chain (useEngineStatusRecheck).
 * Re-arms after each read even when the read changes nothing, re-arms through a suspended tick, never stacks two
 * timers, stops when the status settles, and clears its timer on unmount.
 */
import { renderHook, act } from '@testing-library/react';
import { useEngineStatusRecheck, ENGINE_STATUS_RECHECK_MS, EngineStatusKind } from '../engine-status-recheck';

interface Props {
  status: EngineStatusKind;
}

async function step(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('S-663 useEngineStatusRecheck', () => {
  let refresh: jest.Mock<Promise<unknown>, []>;
  const suspended = { current: false };

  beforeEach(() => {
    jest.useFakeTimers();
    refresh = jest.fn(async (): Promise<unknown> => null);
    suspended.current = false;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function mount(status: EngineStatusKind): ReturnType<typeof renderHook<void, Props>> {
    return renderHook(({ status: s }: Props) => useEngineStatusRecheck(s, refresh, suspended), {
      initialProps: { status },
    });
  }

  it('re-reads an unsettled status every interval although the read changes nothing (one read per tick)', async () => {
    mount('error');
    await step(ENGINE_STATUS_RECHECK_MS - 1);
    expect(refresh).toHaveBeenCalledTimes(0);
    await step(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await step(ENGINE_STATUS_RECHECK_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    await step(ENGINE_STATUS_RECHECK_MS);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it('a suspended tick skips the read but re-arms, so the chain resumes when polling does', async () => {
    suspended.current = true;
    mount('starting');
    await step(ENGINE_STATUS_RECHECK_MS);
    await step(ENGINE_STATUS_RECHECK_MS);
    expect(refresh).toHaveBeenCalledTimes(0);
    suspended.current = false;
    await step(ENGINE_STATUS_RECHECK_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('never stacks timers: a status change replaces the pending one', async () => {
    const { rerender } = mount('error');
    await step(ENGINE_STATUS_RECHECK_MS - 1000);
    rerender({ status: 'starting' });
    await step(1000);
    expect(refresh).toHaveBeenCalledTimes(0); // the old timer was cleared
    await step(ENGINE_STATUS_RECHECK_MS - 1000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('a settled status ends the chain; settled from the start arms nothing', async () => {
    const { rerender } = mount('error');
    await step(ENGINE_STATUS_RECHECK_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    rerender({ status: 'running' });
    await step(ENGINE_STATUS_RECHECK_MS * 5);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('clears its timer on unmount', async () => {
    const { unmount } = mount('error');
    unmount();
    expect(jest.getTimerCount()).toBe(0);
    await step(ENGINE_STATUS_RECHECK_MS * 3);
    expect(refresh).toHaveBeenCalledTimes(0);
  });

  it('a failed read still re-arms', async () => {
    refresh.mockImplementation(async (): Promise<unknown> => {
      throw new Error('ipc gone');
    });
    mount('error');
    await step(ENGINE_STATUS_RECHECK_MS);
    await step(ENGINE_STATUS_RECHECK_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
