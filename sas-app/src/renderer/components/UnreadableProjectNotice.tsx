/** Web: says that the open project's saved data cannot be read, for as long as that is so, and hands the data over. */
import React, { useEffect, useState } from 'react';
import { activeProjectId } from '../services/browserProjectSession';
import { unreadableProject } from '../services/browserUnreadableProject';

const read = () => {
  const projectId = activeProjectId();
  const found = unreadableProject(projectId);
  return found && { ...found, projectId };
};

export const UnreadableProjectNotice: React.FC = () => {
  const [found, setFound] = useState(read);
  useEffect(() => {
    const again = (): void => setFound(read());
    window.addEventListener('sas:project-switched', again);
    return () => window.removeEventListener('sas:project-switched', again);
  }, []);
  if (!found) return null;

  const download = (): void => {
    const url = URL.createObjectURL(new Blob([found.text], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `unreadable-project-${found.projectId}.txt`;
    link.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div role="alert" data-testid="unreadable-project"
      className="fixed top-14 left-3 right-3 sm:left-auto sm:right-4 sm:max-w-sm z-[9999] sas-modal-frame rounded-md border border-sas-danger/70 bg-sas-panel text-sas-text px-3.5 py-2.5 shadow-2xl text-xs">
      <div className="font-display tracking-wide text-sm text-sas-text">{found.left ? 'Some of this project could not be read' : "This project can't be read"}</div>
      <p className="mt-1 text-sas-muted leading-relaxed">
        {found.left
          ? 'You see it as it was at its last save. The newer data was kept.'
          : 'Nothing was saved over it. Reload the page: a newer Lab may have saved it. If that does not help, download its data, then open another project or start a new one.'}
      </p>
      <div className="mt-2.5 flex gap-2">
        {found.text && (
          <button type="button" onClick={download} className="min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded border border-sas-border hover:border-sas-accent transition-colors">Download its data</button>
        )}
        <button type="button" onClick={() => setFound(null)} className="min-h-[36px] sm:min-h-0 px-2.5 py-1 rounded text-sas-muted hover:text-sas-text transition-colors">Hide</button>
      </div>
    </div>
  );
};
