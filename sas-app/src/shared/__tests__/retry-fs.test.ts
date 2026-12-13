/**
 * Tests for shared/retry-fs.ts — the bounded EBUSY/EPERM retry helpers used
 * by every "delete/rename a file the engine or an AV scanner may still hold"
 * call site. Deterministic: injectable sleep, no real timers, no real fs.
 */

import { retryOnBusy, retryOnBusySync } from '../retry-fs';

function errnoError(code: string): NodeJS.ErrnoException {
  const err = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

/** fn that fails `failures` times with `code`, then returns 'ok'. */
function flaky(code: string, failures: number): jest.Mock<string, []> {
  let remaining = failures;
  return jest.fn((): string => {
    if (remaining > 0) {
      remaining--;
      throw errnoError(code);
    }
    return 'ok';
  });
}

const noSleep = jest.fn((_ms: number): Promise<void> => Promise.resolve());

beforeEach(() => noSleep.mockClear());

describe('retryOnBusy', () => {
  it('retries EBUSY on every platform and eventually succeeds', async () => {
    const fn = flaky('EBUSY', 2);
    await expect(retryOnBusy(fn, { platform: 'darwin', sleep: noSleep })).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('retries EPERM and EACCES only on win32', async () => {
    for (const code of ['EPERM', 'EACCES']) {
      const winFn = flaky(code, 1);
      await expect(retryOnBusy(winFn, { platform: 'win32', sleep: noSleep })).resolves.toBe('ok');
      expect(winFn).toHaveBeenCalledTimes(2);

      const macFn = flaky(code, 1);
      await expect(retryOnBusy(macFn, { platform: 'darwin', sleep: noSleep })).rejects.toThrow(code);
      expect(macFn).toHaveBeenCalledTimes(1);
    }
  });

  it('propagates non-busy errors immediately without retrying', async () => {
    const fn = flaky('ENOENT', 1);
    await expect(retryOnBusy(fn, { platform: 'win32', sleep: noSleep })).rejects.toThrow('ENOENT');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it('rethrows the last error after exhausting the budget', async () => {
    const fn = flaky('EBUSY', 10);
    await expect(
      retryOnBusy(fn, { retries: 3, platform: 'win32', sleep: noSleep }),
    ).rejects.toThrow('EBUSY');
    expect(fn).toHaveBeenCalledTimes(4); // 1 try + 3 retries
  });

  it('backs off exponentially from delayMs', async () => {
    const fn = flaky('EBUSY', 3);
    await retryOnBusy(fn, { delayMs: 100, platform: 'win32', sleep: noSleep });
    expect(noSleep.mock.calls.map((c) => c[0])).toEqual([100, 200, 400]);
  });

  it('supports async fns', async () => {
    let first = true;
    const fn = async (): Promise<string> => {
      if (first) {
        first = false;
        throw errnoError('EBUSY');
      }
      return 'async-ok';
    };
    await expect(retryOnBusy(fn, { sleep: noSleep })).resolves.toBe('async-ok');
  });

  it('propagates errors without a code property immediately', async () => {
    const fn = jest.fn((): string => {
      throw new Error('plain failure');
    });
    await expect(retryOnBusy(fn, { platform: 'win32', sleep: noSleep })).rejects.toThrow(
      'plain failure',
    );
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('retryOnBusySync', () => {
  it('retries EBUSY and returns the eventual result', () => {
    const fn = flaky('EBUSY', 2);
    // delayMs 1 keeps the blocking Atomics.wait sleeps negligible.
    expect(retryOnBusySync(fn, { platform: 'win32', delayMs: 1 })).toBe('ok');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('does not retry EPERM on POSIX', () => {
    const fn = flaky('EPERM', 1);
    expect(() => retryOnBusySync(fn, { platform: 'darwin', delayMs: 1 })).toThrow('EPERM');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('rethrows after exhausting the (small) sync budget', () => {
    const fn = flaky('EBUSY', 10);
    expect(() => retryOnBusySync(fn, { retries: 2, platform: 'win32', delayMs: 1 })).toThrow(
      'EBUSY',
    );
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('propagates non-busy errors immediately', () => {
    const fn = flaky('ENOTEMPTY', 1);
    expect(() => retryOnBusySync(fn, { platform: 'win32', delayMs: 1 })).toThrow('ENOTEMPTY');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
