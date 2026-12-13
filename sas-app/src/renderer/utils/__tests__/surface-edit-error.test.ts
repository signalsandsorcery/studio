/**
 * surfaceEditError tests.
 *
 * The toast routing matters: a silent `console.error` on a failed edit
 * IPC means a user loses their edit with no UI feedback. The original
 * regression (pre-c70f2bdd) was exactly that. These tests pin the
 * routing so a future refactor can't quietly drop a branch.
 */

import { surfaceEditError, type ToastInterface, type EditIpcResult } from '../surface-edit-error';

function makeToast(): { toast: ToastInterface; warningCalls: Array<[string, string?]>; errorCalls: Array<[string, string?]> } {
  const warningCalls: Array<[string, string?]> = [];
  const errorCalls: Array<[string, string?]> = [];
  return {
    toast: {
      warning: (title, message) => { warningCalls.push([title, message]); },
      error: (title, message) => { errorCalls.push([title, message]); },
    },
    warningCalls,
    errorCalls,
  };
}

describe('surfaceEditError', () => {
  it('does nothing when result.success is true', () => {
    const { toast, warningCalls, errorCalls } = makeToast();
    surfaceEditError('update event', { success: true }, toast);
    expect(warningCalls).toHaveLength(0);
    expect(errorCalls).toHaveLength(0);
  });

  it('routes "Concurrent edit detected" to a WARNING toast (not error)', () => {
    const { toast, warningCalls, errorCalls } = makeToast();
    const result: EditIpcResult = {
      success: false,
      error: 'Concurrent edit detected on transition abc-123 (priorEditVersion=4 mismatch). Re-fetch and retry.',
    };
    surfaceEditError('update event', result, toast);
    expect(errorCalls).toHaveLength(0);
    expect(warningCalls).toHaveLength(1);
    expect(warningCalls[0][0]).toBe('Edit conflict');
    expect(warningCalls[0][1]).toMatch(/refreshed|try again/i);
  });

  it('matches "Concurrent edit" case-insensitively', () => {
    // The IPC error capitalization shouldn't matter — match
    // case-insensitively so a lower-case error from a future code
    // path still triggers the right toast.
    const { toast, warningCalls } = makeToast();
    surfaceEditError('foo', { success: false, error: 'concurrent edit on row x' }, toast);
    expect(warningCalls).toHaveLength(1);
  });

  it('routes generic errors to an ERROR toast labeled with the operation', () => {
    const { toast, warningCalls, errorCalls } = makeToast();
    surfaceEditError('set drum crossfade', { success: false, error: 'invalid plan: bar > 4' }, toast);
    expect(warningCalls).toHaveLength(0);
    expect(errorCalls).toHaveLength(1);
    expect(errorCalls[0][0]).toBe('Could not set drum crossfade');
    expect(errorCalls[0][1]).toBe('invalid plan: bar > 4');
  });

  it('falls back to "Unknown error" when result.error is missing', () => {
    const { toast, errorCalls } = makeToast();
    surfaceEditError('add event', { success: false }, toast);
    expect(errorCalls[0][1]).toBe('Unknown error');
  });

  it('does not throw when toast is undefined (e.g. headless renderer test)', () => {
    expect(() => surfaceEditError('foo', { success: false, error: 'x' }, undefined)).not.toThrow();
  });

  it('still console.errors even when toast is undefined (so the failure is debuggable)', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    surfaceEditError('foo', { success: false, error: 'bad shape' }, undefined);
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining('foo failed'),
      expect.stringContaining('bad shape'),
    );
    spy.mockRestore();
  });

  it('the operation name appears verbatim in the error toast title (no leakage of internal labels)', () => {
    // Pinning this so a refactor that changes "Could not X" → "X failed"
    // requires updating the test (and the user-facing copy
    // intentionally).
    const { toast, errorCalls } = makeToast();
    surfaceEditError('set programmed fill override', { success: false, error: 'oops' }, toast);
    expect(errorCalls[0][0]).toBe('Could not set programmed fill override');
  });
});
