/**
 * Toast container component that displays all active toasts
 */
import React from 'react';
import { useToast } from '../contexts/ToastContext';
import type { Toast as Notice } from '../types/toast';
import { useFingerPage } from '../utils/fingerPage';
import { Toast } from './Toast';

/** A notice on a phone goes sooner when another one waits behind it. */
const WHILE_OTHERS_WAIT_MS = 2500;

/** On a phone notices come one at a time: failures first, and those that stay until somebody closes them last. */
function oneOf(toasts: readonly Notice[]): Notice[] {
  const stays = (one: Notice): boolean => one.duration === 0;
  const failed = (one: Notice): boolean => one.type === 'error' || one.type === 'warning';
  const next = toasts.find((one) => failed(one) && !stays(one)) ?? toasts.find((one) => !stays(one)) ?? toasts[0];
  if (!next) return [];
  const hurry = toasts.length > 1 && !failed(next) && !stays(next);
  return [hurry ? { ...next, duration: Math.min(next.duration ?? WHILE_OTHERS_WAIT_MS, WHILE_OTHERS_WAIT_MS) } : next];
}

export function ToastContainer(): JSX.Element {
  const { toasts, hideToast } = useToast();
  const phone = useFingerPage();

  return (
    <div className="fixed top-1.5 right-2 left-2 sm:top-4 sm:right-4 sm:left-auto z-[9999] flex flex-col items-center sm:items-end pointer-events-none">
      {/* On a phone a notice lies over what one works with: a tap goes through it, but for its own buttons */}
      <div className="sm:pointer-events-auto max-w-full flex flex-col items-center sm:items-end">
        {(phone ? oneOf(toasts) : toasts).map((toast) => (
          <Toast
            key={toast.id}
            toast={toast}
            onClose={hideToast}
          />
        ))}
      </div>
    </div>
  );
}
