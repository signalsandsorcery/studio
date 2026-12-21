import { describe, it, expect } from '@jest/globals';
import { toErrorMessage } from '../error-message';

describe('error-message shared helper', () => {
  it('extracts message from Error instances and stringifies non-Error values', () => {
    expect(toErrorMessage(new Error('boom'))).toBe('boom');
    expect(toErrorMessage(new TypeError('bad type'))).toBe('bad type');
    expect(toErrorMessage('plain string')).toBe('plain string');
    expect(toErrorMessage(422)).toBe('422');
    expect(toErrorMessage(null)).toBe('null');
  });
});
