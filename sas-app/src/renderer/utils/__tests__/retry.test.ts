import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { retry, isRetryableError, withRetry } from '../retry';

describe('retry', () => {
  describe('with fake timers (success paths)', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should succeed on the first try when fn resolves', async () => {
      const fn = jest.fn<() => Promise<string>>().mockResolvedValue('ok');

      const result = await retry(fn);

      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(1);
    });

    it('should succeed on the second try after first failure', async () => {
      const fn = jest.fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error('fail'))
        .mockResolvedValue('ok');

      const resultPromise = retry(fn, { maxAttempts: 3, delay: 100, backoff: 'exponential' });

      // Advance past the first backoff delay (100ms * 2^0 = 100ms)
      await jest.advanceTimersByTimeAsync(100);

      const result = await resultPromise;
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(2);
    });

    it('should use linear backoff timing', async () => {
      const fn = jest.fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error('fail 1'))
        .mockRejectedValueOnce(new Error('fail 2'))
        .mockResolvedValue('ok');

      const resultPromise = retry(fn, { maxAttempts: 3, delay: 100, backoff: 'linear' });

      // Linear backoff: delay * attempt
      // After attempt 1 fails: wait 100 * 1 = 100ms
      await jest.advanceTimersByTimeAsync(100);
      // After attempt 2 fails: wait 100 * 2 = 200ms
      await jest.advanceTimersByTimeAsync(200);

      const result = await resultPromise;
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(3);
    });

    it('should use exponential backoff timing', async () => {
      const fn = jest.fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error('fail 1'))
        .mockRejectedValueOnce(new Error('fail 2'))
        .mockResolvedValue('ok');

      const resultPromise = retry(fn, { maxAttempts: 3, delay: 100, backoff: 'exponential' });

      // Exponential backoff: delay * 2^(attempt-1)
      // After attempt 1 fails: wait 100 * 2^0 = 100ms
      await jest.advanceTimersByTimeAsync(100);
      // After attempt 2 fails: wait 100 * 2^1 = 200ms
      await jest.advanceTimersByTimeAsync(200);

      const result = await resultPromise;
      expect(result).toBe('ok');
      expect(fn).toHaveBeenCalledTimes(3);
    });

    it('should call the onRetry callback on each retry', async () => {
      const onRetry = jest.fn<(attempt: number, error: Error) => void>();
      const fn = jest.fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error('fail 1'))
        .mockRejectedValueOnce(new Error('fail 2'))
        .mockResolvedValue('ok');

      const resultPromise = retry(fn, {
        maxAttempts: 3,
        delay: 100,
        backoff: 'exponential',
        onRetry
      });

      await jest.advanceTimersByTimeAsync(100);
      await jest.advanceTimersByTimeAsync(200);

      await resultPromise;

      expect(onRetry).toHaveBeenCalledTimes(2);
      expect(onRetry).toHaveBeenCalledWith(1, expect.objectContaining({ message: 'fail 1' }));
      expect(onRetry).toHaveBeenCalledWith(2, expect.objectContaining({ message: 'fail 2' }));
    });

    it('should use default options when none provided', async () => {
      const fn = jest.fn<() => Promise<string>>()
        .mockRejectedValueOnce(new Error('fail'))
        .mockResolvedValue('ok');

      const resultPromise = retry(fn);

      // Default: delay=1000, backoff=exponential, maxAttempts=3
      // After attempt 1 fails: wait 1000 * 2^0 = 1000ms
      await jest.advanceTimersByTimeAsync(1000);

      const result = await resultPromise;
      expect(result).toBe('ok');
    });
  });

  describe('with real timers (failure/rejection paths)', () => {
    it('should exhaust all attempts and throw the last error', async () => {
      const fn = jest.fn<() => Promise<string>>().mockImplementation(() => {
        return Promise.reject(new Error('persistent failure'));
      });

      await expect(
        retry(fn, { maxAttempts: 3, delay: 1, backoff: 'linear' })
      ).rejects.toThrow('persistent failure');

      expect(fn).toHaveBeenCalledTimes(3);
    });

    it('should not call onRetry when the last attempt fails (it throws instead)', async () => {
      const onRetry = jest.fn<(attempt: number, error: Error) => void>();
      const fn = jest.fn<() => Promise<string>>().mockImplementation(() => {
        return Promise.reject(new Error('fail'));
      });

      await expect(
        retry(fn, { maxAttempts: 2, delay: 1, backoff: 'linear', onRetry })
      ).rejects.toThrow('fail');

      // onRetry is called after attempt 1 (not after the final attempt 2)
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledWith(1, expect.objectContaining({ message: 'fail' }));
    });

    it('should wrap non-Error thrown values into Error objects', async () => {
      const fn = jest.fn<() => Promise<string>>().mockImplementation(() => {
        return Promise.reject('string error');
      });

      await expect(
        retry(fn, { maxAttempts: 1, delay: 1 })
      ).rejects.toThrow('string error');
    });

    it('should handle maxAttempts of 1 (no retries)', async () => {
      const fn = jest.fn<() => Promise<string>>().mockImplementation(() => {
        return Promise.reject(new Error('immediate fail'));
      });

      await expect(
        retry(fn, { maxAttempts: 1 })
      ).rejects.toThrow('immediate fail');

      expect(fn).toHaveBeenCalledTimes(1);
    });
  });
});

describe('isRetryableError', () => {
  it('should return true for fetch errors', () => {
    expect(isRetryableError(new Error('fetch failed'))).toBe(true);
  });

  it('should return true for network errors', () => {
    expect(isRetryableError(new Error('network error occurred'))).toBe(true);
  });

  it('should return true for timeout errors', () => {
    expect(isRetryableError(new Error('request timeout'))).toBe(true);
  });

  it('should return true for MCP not connected errors', () => {
    expect(isRetryableError(new Error('MCP server not connected'))).toBe(true);
  });

  it('should return false for MCP errors without "not connected"', () => {
    expect(isRetryableError(new Error('MCP invalid params'))).toBe(false);
  });

  it('should return true for 500 server errors', () => {
    expect(isRetryableError(new Error('Server returned 500'))).toBe(true);
  });

  it('should return true for 502 server errors', () => {
    expect(isRetryableError(new Error('Server returned 502'))).toBe(true);
  });

  it('should return true for 503 server errors', () => {
    expect(isRetryableError(new Error('Server returned 503'))).toBe(true);
  });

  it('should return true for 504 server errors', () => {
    expect(isRetryableError(new Error('Server returned 504'))).toBe(true);
  });

  it('should return false for non-retryable errors', () => {
    expect(isRetryableError(new Error('invalid argument'))).toBe(false);
  });

  it('should return false for 4xx client errors', () => {
    expect(isRetryableError(new Error('Server returned 400'))).toBe(false);
    expect(isRetryableError(new Error('Server returned 404'))).toBe(false);
    expect(isRetryableError(new Error('Server returned 401'))).toBe(false);
  });
});

describe('withRetry', () => {
  describe('with fake timers (success paths)', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should wrap a function and return a retrying version', async () => {
      const fn = jest.fn<(a: number, b: string) => Promise<string>>()
        .mockResolvedValue('result');

      const wrapped = withRetry(fn, { maxAttempts: 3 });
      const result = await wrapped(42, 'hello');

      expect(result).toBe('result');
      expect(fn).toHaveBeenCalledWith(42, 'hello');
    });

    it('should pass arguments through to the wrapped function on retry', async () => {
      const fn = jest.fn<(x: number) => Promise<number>>()
        .mockRejectedValueOnce(new Error('fail'))
        .mockResolvedValue(100);

      const wrapped = withRetry(fn, { maxAttempts: 2, delay: 50, backoff: 'linear' });
      const resultPromise = wrapped(42);

      // Linear backoff: delay * attempt = 50 * 1 = 50ms
      await jest.advanceTimersByTimeAsync(50);

      const result = await resultPromise;
      expect(result).toBe(100);
      // Both calls should receive the same argument
      expect(fn).toHaveBeenCalledTimes(2);
      expect(fn).toHaveBeenNthCalledWith(1, 42);
      expect(fn).toHaveBeenNthCalledWith(2, 42);
    });
  });

  describe('with real timers (failure paths)', () => {
    it('should throw after exhausting retries on the wrapped function', async () => {
      const fn = jest.fn<() => Promise<string>>().mockImplementation(() => {
        return Promise.reject(new Error('always fails'));
      });

      const wrapped = withRetry(fn, { maxAttempts: 2, delay: 1, backoff: 'linear' });

      await expect(wrapped()).rejects.toThrow('always fails');
      expect(fn).toHaveBeenCalledTimes(2);
    });
  });
});
