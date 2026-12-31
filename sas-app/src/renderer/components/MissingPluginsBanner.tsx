/**
 * MissingPluginsBanner
 *
 * Rendered at the top of the workstation when a project references
 * generator plugins that aren't installed on this machine. Tells the
 * user which plugins are missing, which tracks they own, and whether
 * those tracks have been auto-muted (live-generating plugins) or are
 * still playing read-only (baked content).
 */

import React, { useState } from 'react';

export interface MissingPluginEntry {
  pluginId: string;
  requiresRuntime: boolean;
  trackIds: string[];
  audioTrackIds: string[];
}

export interface MissingPluginsBannerProps {
  missing: MissingPluginEntry[];
  onDismiss?: () => void;
  /** Optional callback to focus/filter the affected tracks in the UI. */
  onShowAffectedTracks?: (trackIds: string[]) => void;
}

function affectedTrackCount(entry: MissingPluginEntry): number {
  return entry.trackIds.length + entry.audioTrackIds.length;
}

export function MissingPluginsBanner({
  missing,
  onDismiss,
  onShowAffectedTracks,
}: MissingPluginsBannerProps): React.ReactElement | null {
  const [dismissed, setDismissed] = useState(false);

  if (dismissed || missing.length === 0) return null;

  const anyMuted = missing.some((m: MissingPluginEntry): boolean => m.requiresRuntime);

  return (
    <div
      data-testid="missing-plugins-banner"
      className="m-3 rounded-md border border-sas-brass/40 bg-sas-brass/10 p-3 text-sm text-sas-brass"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex-1">
          <p className="font-medium">
            {missing.length === 1
              ? '1 plugin referenced by this project is not installed'
              : `${missing.length} plugins referenced by this project are not installed`}
          </p>
          <p className="mt-1 text-xs text-sas-muted">
            {anyMuted
              ? 'Live-generating plugins: affected tracks were muted. Baked content keeps playing read-only.'
              : 'Baked content keeps playing. Regeneration and plugin controls are unavailable.'}
          </p>
          <ul className="mt-2 space-y-1">
            {missing.map((entry: MissingPluginEntry) => (
              <li key={entry.pluginId} className="flex items-center gap-2 text-xs">
                <code className="font-mono text-sas-text">{entry.pluginId}</code>
                <span className="text-sas-muted">
                  — {affectedTrackCount(entry)} track
                  {affectedTrackCount(entry) === 1 ? '' : 's'}
                  {entry.requiresRuntime ? ' · muted' : ' · read-only'}
                </span>
                {onShowAffectedTracks && (
                  <button
                    type="button"
                    className="ml-2 text-sas-brass underline hover:text-sas-accent-hover"
                    onClick={(): void =>
                      onShowAffectedTracks([...entry.trackIds, ...entry.audioTrackIds])
                    }
                  >
                    show
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
        <button
          type="button"
          aria-label="Dismiss"
          className="text-sas-brass hover:text-sas-accent-hover"
          onClick={(): void => {
            setDismissed(true);
            onDismiss?.();
          }}
        >
          ×
        </button>
      </div>
    </div>
  );
}

export default MissingPluginsBanner;
