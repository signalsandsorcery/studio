/**
 * @jest-environment jsdom
 *
 * S-158: a freeze pass's partial toast carries the way out — an "Unfreeze all" action for its
 * scope (a scene, or ALL_SCENES), which runs the latest registered handler.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

import { freezeFailureToastOptions, showFreezeFailureToast } from '../freeze-refusal-toast';
import { ALL_SCENES, resetFreezeToggleForTests, setScopeUnfreezer } from '../freeze-toggle';
import type { ToastOptions } from '../../types/toast';

beforeEach(() => resetFreezeToggleForTests());
afterEach(() => {
  delete (window as unknown as { showToast?: unknown }).showToast;
});

describe('the "Unfreeze all" action', () => {
  it('runs the registered unfreezer for its scope', () => {
    const unfreezer = jest.fn();
    setScopeUnfreezer(unfreezer);
    const opts = freezeFailureToastOptions('Freeze All — partial', '0 ok · 1 failed', ALL_SCENES);
    expect(opts.action?.label).toBe('Unfreeze all');
    opts.action?.onClick();
    expect(unfreezer).toHaveBeenCalledWith(ALL_SCENES);
  });

  it('no scope → the plain error toast (no action)', () => {
    expect(freezeFailureToastOptions('Freeze Failed', 'x').action).toBeUndefined();
  });

  it('showFreezeFailureToast shows the action toast for a scope', () => {
    const shown: ToastOptions[] = [];
    (window as unknown as { showToast: (o: ToastOptions) => void }).showToast = (o: ToastOptions): void => {
      shown.push(o);
    };
    showFreezeFailureToast('Freeze Failed', 'pad: SILENT', 'fminor');
    expect(shown).toHaveLength(1);
    expect(shown[0].action?.label).toBe('Unfreeze all');
  });
});
