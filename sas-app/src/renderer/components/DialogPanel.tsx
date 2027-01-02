import React, { useRef } from 'react';
import { useDialogFocus } from '../hooks/useKeptFocus';

/** The frame of a dialog that is there only while it is open: it takes the keyboard, keeps Tab inside, and gives it back. */
export function DialogPanel({ className = '', children }: { className?: string; children: React.ReactNode }): React.ReactElement {
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel);
  return <div ref={panel} tabIndex={-1} className={`${className} focus:outline-none`}>{children}</div>;
}
