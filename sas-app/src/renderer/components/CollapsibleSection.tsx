import React, { useState } from 'react';

interface CollapsibleSectionProps {
  title: string;
  defaultOpen?: boolean;
  forceOpen?: boolean;
  children: React.ReactNode;
}

const CollapsibleSection: React.FC<CollapsibleSectionProps> = ({
  title,
  defaultOpen = true,
  forceOpen,
  children
}) => {
  const [isOpen, setIsOpen] = useState(defaultOpen);

  React.useEffect(() => {
    if (forceOpen) {
      setIsOpen(true);
    }
  }, [forceOpen]);

  return (
    <div className={`border rounded-md overflow-hidden transition-colors ${isOpen ? 'border-sas-accent/35 bg-sas-bg/65' : 'border-sas-border/90 bg-sas-panel-alt/55'}`}>
      <button
        onClick={() => setIsOpen(!isOpen)}
        aria-expanded={isOpen}
        className="w-full px-4 py-3 bg-sas-panel-alt/80 hover:bg-sas-panel-alt flex items-center justify-between gap-2 transition-colors text-left"
      >
        <span className="text-xs sm:text-sm font-medium text-sas-text tracking-wide flex items-center gap-2">
          <span aria-hidden="true" className={`text-[10px] transition-colors ${isOpen ? 'text-sas-brass' : 'text-sas-muted/60'}`}>✦</span>
          <span>{title}</span>
        </span>
        <svg
          className={`w-4 h-4 text-sas-muted shrink-0 transform transition-transform duration-200 ${
            isOpen ? 'rotate-180 text-sas-accent' : ''
          }`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M19 9l-7 7-7-7"
          />
        </svg>
      </button>
      {isOpen && (
        <div className="p-4 space-y-3.5 bg-sas-bg/55 border-t border-sas-border/70">
          {children}
        </div>
      )}
    </div>
  );
};

export default CollapsibleSection;