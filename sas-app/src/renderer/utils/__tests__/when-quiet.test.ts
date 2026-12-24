import { whenQuiet } from '../when-quiet';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

/** One change each `every` ms, for `ms`. */
const busy = async (changed: (reason: string) => void, ms: number, every = 100): Promise<void> => {
  for (let at = 0; at < ms; at += every) { changed(`at ${at}`); await jest.advanceTimersByTimeAsync(every); }
};

it('waits for quiet: a few changes are read once, half a second after the last', async () => {
  const run = jest.fn(async () => undefined);
  const { changed } = whenQuiet(run);
  await busy(changed, 300);
  await jest.advanceTimersByTimeAsync(399);
  expect(run).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(run.mock.calls).toEqual([['at 200']]);
  await jest.advanceTimersByTimeAsync(10_000);
  expect(run).toHaveBeenCalledTimes(1);
});

it('without a pause it reads about once a second, not at the end only and not for each change', async () => {
  const run = jest.fn(async () => undefined);
  const { changed } = whenQuiet(run);
  await busy(changed, 10_000);
  expect(run.mock.calls.length).toBeGreaterThanOrEqual(8);
  expect(run.mock.calls.length).toBeLessThanOrEqual(10);
});

it('a slow read ends before the next begins, and what changed during it is read', async () => {
  let now = 0, most = 0;
  const run = jest.fn(async () => { most = Math.max(most, ++now); await new Promise(resolve => setTimeout(resolve, 3_000)); now--; });
  const { changed } = whenQuiet(run);
  await busy(changed, 5_000);
  await jest.advanceTimersByTimeAsync(10_000);
  expect(most).toBe(1);
  expect(run.mock.calls.at(-1)).toEqual(['at 4900']);
  expect(run).toHaveBeenCalledTimes(2);
});

it('goes on after a read that failed, and does nothing once stopped', async () => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const run = jest.fn(async () => undefined as unknown);
  run.mockRejectedValueOnce(new Error('gone'));
  const { changed, stop } = whenQuiet(run);
  changed('one'); await jest.advanceTimersByTimeAsync(600);
  changed('two'); await jest.advanceTimersByTimeAsync(600);
  expect(run).toHaveBeenCalledTimes(2);
  changed('three'); stop(); await jest.advanceTimersByTimeAsync(5_000);
  expect(run).toHaveBeenCalledTimes(2);
  error.mockRestore();
});
