/** @jest-environment node */
import { stayOnPage } from '../stay-on-page';

type Leave = (event: { url: string; isMainFrame: boolean; preventDefault(): void }) => void;

function shown(at: string, open = jest.fn(async (_address: string): Promise<void> => undefined)) {
  const on = new Map<string, Leave>();
  let ask: (details: { url: string }) => { action: string };
  stayOnPage({ getURL: () => at, on: (name: string, run: Leave) => on.set(name, run), setWindowOpenHandler: (run: typeof ask) => { ask = run; } } as never, open);
  const leaves = (by: string, url: string, isMainFrame = true): boolean => {
    let stopped = false;
    on.get(by)!({ url, isMainFrame, preventDefault: () => { stopped = true; } });
    return !stopped;
  };
  return { open, leaves, window: (url: string) => ask({ url }) };
}
const HOME = 'file:///Applications/Studio.app/dist/renderer/index.html';

it.each(['will-navigate', 'will-redirect'])('%s: a web address opens in the browser, any other nowhere, and the page stays', (by) => {
  const { open, leaves } = shown(`${HOME}#scene`);
  expect(leaves(by, 'https://example.com/a?b=c')).toBe(false);
  for (const url of ['file:///Applications/Other.app/index.html', 'file:///x.exe', 'data:text/html,hello', 'other:thing']) expect(leaves(by, url)).toBe(false);
  expect(open.mock.calls).toEqual([['https://example.com/a?b=c']]);
});

it('the page itself is loaded again, and a frame in it goes where it likes', () => {
  const { open, leaves } = shown(`${HOME}?a=1#scene`);
  expect([leaves('will-navigate', HOME), leaves('will-navigate', `${HOME}?b#c`), leaves('will-navigate', 'https://example.com', false)]).toEqual([true, true, true]);
  expect(open).not.toHaveBeenCalled();
});

it('no second window; a browser that does not open breaks nothing', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { open, window } = shown(HOME, jest.fn(async (_address: string): Promise<void> => { throw new Error('no browser'); }));
  expect([window('https://example.com'), window('file:///x.exe')]).toEqual([{ action: 'deny' }, { action: 'deny' }]);
  await Promise.resolve();
  expect(open).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});
