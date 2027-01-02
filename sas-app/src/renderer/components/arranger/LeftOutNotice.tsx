import React from 'react';
import { leftOutWords, type LeftOut } from '../../../shared/left-out';

/** Export and Publish say what will be missing, before they begin. */
export const LeftOutNotice: React.FC<{ left: Partial<LeftOut>; testId: string; more?: string }> = ({ left, testId, more = '' }) => {
  const { first, rows } = leftOutWords(left);
  if (!first && !rows) return null;
  return (
    <div className="text-[11px] mb-3" data-testid={testId}>
      {first && <p className="text-sas-brass">{first}</p>}
      {rows && <p className="text-sas-muted">{rows}{more}</p>}
    </div>
  );
};
