import React from 'react';

/** Studio Web says which files it opens where a file is chosen: in the project list and in the Project menu. */
export const OpensWhat: React.FC<{ className?: string }> = ({ className = '' }) => (
  <p className={`text-xs text-sas-muted ${className}`} data-testid="opens-what">Opens .sasplay files. Desktop projects can’t be opened in Studio Web.</p>
);
