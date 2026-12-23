import { renderHook } from '@testing-library/react';
import { useDesktopTempo } from '../useDesktopTempo';

function setup() {
  const send = jest.fn(async (_bpm: number, _id: string, _revision: string, _undoStep?: string) => ({ success: true }));
  const apply = jest.fn();
  const useSubject = ({ id, revision }: { id: string; revision: string }) =>
    useDesktopTempo(id, revision, send, apply);
  const hook = renderHook(useSubject, { initialProps: { id: 'A', revision: '1' } });
  return { ...hook, send, apply };
}

// #683 row 85: a tempo that is part of a page action (a contract description) is saved in that action's undo step.
it('sends the undo step of the page action a tempo belongs to, and nothing more when it has none', async () => {
  const { result, send } = setup();
  expect(await result.current(118, 'plan:page-1')).toBe(true);
  expect(await result.current(119)).toBe(true);
  expect(send.mock.calls).toEqual([[118, 'A', '1', 'plan:page-1'], [119, 'A', '1']]);
});

it('submits one scoped edit and publishes after acknowledgement only', async () => {
  const { result, send, apply } = setup();
  const pending = result.current(118);
  expect(apply).not.toHaveBeenCalled();
  expect(await pending).toBe(true);
  expect(send.mock.calls).toEqual([[118, 'A', '1']]);
  expect(apply).toHaveBeenCalledTimes(1);
});

it.each(['switch', 'reopen', 'unmount', 'undo', 'redo', 'unbound'])('drops old tempo on %s', async action => {
  const { result, rerender, unmount, send, apply } = setup();
  const before = result.current;
  const pending = before(128);
  if (action === 'unmount') unmount();
  else if (action === 'undo' || action === 'redo') window.dispatchEvent(new Event('edit:' + action));
  else if (action === 'unbound') rerender({ id: '', revision: '' });
  else rerender({ id: action === 'switch' ? 'B' : 'A', revision: '2' });
  expect(await pending).toBe(false);
  expect(apply).not.toHaveBeenCalled();
  if (action === 'switch' || action === 'reopen' || action === 'unmount') {
    expect(await before(129)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  }
});

it('does not apply older failures or discard the newer successful edit', async () => {
  const { result, send, apply } = setup();
  send.mockRejectedValueOnce(new Error('old'));
  const first = result.current(124);
  const next = result.current(132);
  expect(await first).toBe(false);
  expect(await next).toBe(true);
  expect(apply).toHaveBeenCalledTimes(1);
  expect(apply.mock.calls[0][0]).toBe(132);
});

it('refuses missing identity and never applies a stale or failed response', async () => {
  const { result, rerender, send, apply } = setup();
  send.mockResolvedValueOnce({ success: false });
  await expect(result.current(120)).rejects.toThrow();
  rerender({ id: 'A', revision: '' });
  expect(await result.current(122)).toBe(false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(apply).not.toHaveBeenCalled();
});

it('ignores a refusal from the main process after a missed binding notification', async () => {
  const { result, send, apply } = setup();
  const stale = { success: false, errorCode: 'stale_project' };
  send.mockResolvedValueOnce(stale);
  expect(await result.current(128)).toBe(false);
  expect(apply).not.toHaveBeenCalled();
});
