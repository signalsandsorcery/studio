/** The Arranger's less used buttons behind one, for a page too narrow to show them all. What is in it stays mounted while it is closed. */
import React, { useEffect, useRef, useState } from 'react';

export function MoreMenu({ className, children }: { className: string; children: React.ReactNode }): JSX.Element {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event): void => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [open]);
  return (
    <div ref={root} className="relative" onKeyDown={(e): void => { if (e.key === 'Escape') setOpen(false); }}>
      <button type="button" className={className} data-testid="arrangement-more" aria-label="More" aria-expanded={open} title="More" onClick={(): void => setOpen(!open)}>
        ⋯
      </button>
      <div
        role="group"
        aria-label="More"
        data-testid="arrangement-more-items"
        hidden={!open}
        className={open ? 'absolute right-0 top-full mt-1 z-30 w-56 flex flex-col gap-1 p-2 rounded border border-sas-border bg-sas-panel shadow-lg' : undefined}
      >
        {children}
      </div>
    </div>
  );
}
