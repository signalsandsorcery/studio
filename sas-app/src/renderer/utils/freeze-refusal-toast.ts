/**
 * The error toast of a scene / Freeze ALL ❄ freeze or unfreeze that failed. S-158: when a freeze
 * pass left a scope stuck, the toast carries "Unfreeze all" for it, so the way out is on the message.
 * (#591 C: the S-040 "Open repair box" action went with the duplicate-Sampler repair card.)
 */

import type { ToastOptions } from '../types/toast';
import { requestUnfreezeAll } from './freeze-toggle';

/** The error toast; with an "Unfreeze all" action for `unfreezeScope` (a scene id or ALL_SCENES) when one is given. */
export function freezeFailureToastOptions(title: string, detail: string, unfreezeScope: string | null = null): ToastOptions {
  if (!unfreezeScope) return { type: 'error', title, message: detail };
  return {
    type: 'error',
    title,
    message: detail,
    duration: 20_000,
    action: { label: 'Unfreeze all', onClick: (): void => requestUnfreezeAll(unfreezeScope) },
  };
}

/** Show a freeze/unfreeze failure: with its "Unfreeze all" action when one applies, else the plain error toast. */
export function showFreezeFailureToast(title: string, detail: string, unfreezeScope: string | null = null): void {
  if (unfreezeScope && typeof window.showToast === 'function') {
    window.showToast(freezeFailureToastOptions(title, detail, unfreezeScope));
    return;
  }
  window.toast?.error(title, detail);
}
