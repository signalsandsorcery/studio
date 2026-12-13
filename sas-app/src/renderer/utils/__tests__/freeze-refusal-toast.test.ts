/**
 * The scene ❄ freeze / unfreeze error toast: the plain error toast, or (with a scope) the action toast.
 * #591 C: the S-040 "Open repair box" cases went with the duplicate-Sampler repair card.
 */

import { freezeFailureToastOptions, showFreezeFailureToast } from '../freeze-refusal-toast';
import type { ToastOptions } from '../../types/toast';

describe('freeze-refusal-toast', () => {
  it('without a scope it is the plain error toast (no action)', () => {
    expect(freezeFailureToastOptions('Freeze Failed', 'boom')).toEqual({ type: 'error', title: 'Freeze Failed', message: 'boom' });
  });

  it('showFreezeFailureToast routes: action toast via showToast, else the plain toast.error', () => {
    const showToast = jest.fn((_opts: ToastOptions): string => 'toast-1');
    const error = jest.fn((_title: string, _message?: string): string => 'toast-2');
    (window as unknown as { showToast: unknown }).showToast = showToast;
    (window as unknown as { toast: unknown }).toast = { error };

    showFreezeFailureToast('Freeze Failed', 'pad: SILENT', 'scene-1');
    showFreezeFailureToast('Freeze Failed', 'boom');

    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast.mock.calls[0][0]).toMatchObject({ action: { label: 'Unfreeze all' } });
    expect(error).toHaveBeenCalledWith('Freeze Failed', 'boom');
  });
});
