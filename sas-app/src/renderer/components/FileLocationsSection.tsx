import React, { useCallback, useEffect, useState } from 'react';
import type { AppPathGroup } from '../../shared/types/app-paths.types';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';
import { SYSTEM_WORDS } from '../../shared/system-words';

/**
 * Read-only "File Locations" panel for Settings.
 *
 * Lists every on-disk location the app uses (Ableton export handoff + extension
 * install dir, downloaded sample packs, the SurgeXT preset map, the user's own
 * samples, app data / logs / render cache), each with an "Open" button that
 * reveals it in Finder. None of it is editable. The Ableton group also gets a
 * "Clear Exports" action that deletes the staged export bundles.
 */
const FileLocationsSection: React.FC = () => {
  const [groups, setGroups] = useState<AppPathGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [clearing, setClearing] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await window.electronAPI.appPaths.getPaths();
      setGroups(result);
    } catch (err) {
      window.toast?.error('Could not load paths', err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleReveal = useCallback(async (targetPath: string) => {
    const result = await window.electronAPI.appPaths.reveal(targetPath);
    if (!result.success) {
      window.toast?.warning('Could not open', result.error || 'That location is unavailable.');
    }
  }, []);

  const handleClearExports = useCallback(async () => {
    const confirmed = window.confirm(
      'Delete all staged Ableton export bundles? This removes the exported scene files from the handoff folder. Anything already imported into Ableton is unaffected.',
    );
    if (!confirmed) return;
    setClearing(true);
    try {
      const result = await window.electronAPI.appPaths.clearAbletonExports();
      if (result.success) {
        window.toast?.success(
          'Exports cleared',
          result.removed === 0 ? 'Nothing to remove.' : `Removed ${result.removed} export bundle${result.removed === 1 ? '' : 's'}.`,
        );
        void load();
      } else {
        window.toast?.error('Could not clear exports', result.error || 'Unknown error.');
      }
    } finally {
      setClearing(false);
    }
  }, [load]);

  if (loading) {
    return <p className="text-xs text-sas-muted">Loading locations…</p>;
  }

  return (
    <div className="space-y-5" data-testid="file-locations-section">
      <p className="text-xs text-sas-muted leading-relaxed">
        Where {APP_DISPLAY_NAME} keeps its files. These are read-only — use the buttons to open a
        folder in {SYSTEM_WORDS.fileManager}.
      </p>

      {groups.map((group) => (
        <div key={group.group}>
          <div className="flex items-center justify-between mb-2">
            <h4 className="text-xs font-mono uppercase tracking-wider text-sas-brass">{group.group}</h4>
            {group.group === 'Ableton' && (
              <button
                type="button"
                onClick={handleClearExports}
                disabled={clearing}
                data-testid="clear-ableton-exports-btn"
                className="px-2.5 py-1 text-xs font-mono text-sas-danger bg-sas-danger/10 border border-sas-danger/40 rounded hover:bg-sas-danger hover:text-sas-bg disabled:opacity-50 whitespace-nowrap transition-colors"
              >
                {clearing ? 'Clearing…' : 'Clear Exports'}
              </button>
            )}
          </div>

          <div className="space-y-2">
            {group.entries.map((entry) => (
              <div
                key={entry.label}
                className="p-3 bg-sas-panel border border-sas-border/90 rounded-md"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <p className="text-xs font-medium text-sas-text">{entry.label}</p>
                      <span
                        title={entry.exists ? 'Exists on disk' : 'Not created yet'}
                        className={`inline-block w-1.5 h-1.5 rounded-full ${
                          entry.exists ? 'bg-sas-accent' : 'bg-sas-muted/40'
                        }`}
                      />
                    </div>
                    {entry.description && (
                      <p className="text-xs text-sas-muted mb-1">{entry.description}</p>
                    )}
                    <p className="text-xs text-sas-muted font-mono break-all">{entry.path}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleReveal(entry.path)}
                    className="ml-2 px-2.5 py-1 text-xs font-mono font-medium text-sas-text bg-sas-panel-alt border border-sas-border hover:border-sas-accent hover:text-sas-accent rounded whitespace-nowrap transition-colors"
                  >
                    Open
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
};

export default FileLocationsSection;
