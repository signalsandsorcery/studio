/**
 * Toast notification types and interfaces
 */

export type ToastType = 'success' | 'error' | 'warning' | 'info';

export interface Toast {
  id: string;
  type: ToastType;
  title: string;
  message?: string;
  duration?: number; // milliseconds, 0 = persistent
  action?: {
    label: string;
    onClick: () => void;
  };
  /** S-903 (D-721): a second link beside `action` (the update notice's release notes) */
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
}

export interface ToastOptions {
  type?: ToastType;
  title: string;
  message?: string;
  duration?: number;
  action?: {
    label: string;
    onClick: () => void;
  };
  /** S-903 (D-721): a second link beside `action` (the update notice's release notes) */
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
  /** S-555 r3: called once when the toast is taken away (closed by the user, timed out, or hidden) */
  onDismiss?: () => void;
}
