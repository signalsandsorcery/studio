import React from 'react';

/** Web Lab says which files it opens where a file is chosen: in the project list and in the Project menu. */
export const OpensWhat: React.FC<{ className?: string }> = ({ className = '' }) => (
  <p className={`text-xs text-sas-muted ${className}`} data-testid="opens-what">Opens Web Lab .sasplay project backups. Desktop .sasproject files require Desktop Lab.</p>
);
