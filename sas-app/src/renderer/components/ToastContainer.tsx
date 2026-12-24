/**
 * Toast container component that displays all active toasts
 */
import React from 'react';
import { useToast } from '../contexts/ToastContext';
import { Toast } from './Toast';

export function ToastContainer(): JSX.Element {
  const { toasts, hideToast } = useToast();

  return (
    <div className="fixed top-2 right-2 left-2 sm:top-4 sm:right-4 sm:left-auto z-[9999] flex flex-col items-end pointer-events-none">
      {/* On a phone a notice lies over what one works with: a tap goes through it, but for its own buttons */}
      <div className="sm:pointer-events-auto">
        {toasts.map((toast) => (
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
