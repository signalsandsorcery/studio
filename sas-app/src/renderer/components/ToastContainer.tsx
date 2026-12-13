/**
 * Toast container component that displays all active toasts
 */
import React from 'react';
import { useToast } from '../contexts/ToastContext';
import { Toast } from './Toast';

export function ToastContainer(): JSX.Element {
  const { toasts, hideToast } = useToast();

  return (
    <div className="fixed top-4 right-4 z-[9999] flex flex-col items-end pointer-events-none">
      <div className="pointer-events-auto">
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
