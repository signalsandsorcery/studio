/**
 * TrackSyncPanel — Settings → Troubleshooting.
 *
 * Surfaces the engine↔DB track-sync diagnostic + repair to end users:
 *   - a default-on "Auto-recover out-of-sync tracks" toggle (the background
 *     heal driver), and
 *   - a "Scan now" button that lists ghost tracks (playing in the engine but
 *     absent from the UI), a stale performance-deck notice, and a one-line
 *     summary. Each surfaceable ghost gets a "Surface into UI" button.
 *
 * All behaviour goes through window.electronAPI.reconcile → the same
 * track-reconciliation-service the agent tools + auto-heal driver use.
 */

import React, { useCallback, useEffect, useState } from 'react';
import type {
  TrackSyncReport,
  GhostTrack,
} from '../../../main/services/track-reconciliation-service';
import { plainError } from '../../../shared/plain-error';

export function TrackSyncPanel(): JSX.Element {
  const api = window.electronAPI?.reconcile;

  const [autoHeal, setAutoHeal] = useState(true);
  const [report, setReport] = useState<TrackSyncReport | null>(null);
  const [scanning, setScanning] = useState(false);
  const [surfacingId, setSurfacingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Load the persisted toggle on mount.
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    api
      .getAutoHeal()
      .then((r) => {
        if (!cancelled) setAutoHeal(r.enabled);
      })
      .catch(() => {
        /* leave default */
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  const runScan = useCallback(async (): Promise<void> => {
    if (!api) return;
    setScanning(true);
    setError(null);
    try {
      const res = await api.scan();
      if (res.success && res.report) setReport(res.report);
      else setError(plainError(res.error, 'The folder could not be read. Try again, or choose another one.'));
    } catch (e) {
      setError(plainError(e));
    } finally {
      setScanning(false);
    }
  }, [api]);

  // While a report is shown, refresh it when the auto-heal driver fires.
  useEffect(() => {
    if (!api) return;
    const unsubscribe = api.onAutoHealed(() => {
      if (report) void runScan();
    });
    return unsubscribe;
  }, [api, report, runScan]);

  const handleToggle = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (!api) return;
      setAutoHeal(enabled);
      try {
        await api.setAutoHeal(enabled);
      } catch {
        setAutoHeal(!enabled); // revert on failure
      }
    },
    [api],
  );

  const handleSurface = useCallback(
    async (ghost: GhostTrack): Promise<void> => {
      if (!api) return;
      setSurfacingId(ghost.engineId);
      setError(null);
      try {
        const res = await api.surface(ghost.engineId);
        if (!res.surfaced) {
          setError(`Could not recover "${ghost.name}": ${res.reason || res.error || 'unknown reason'}.`);
        }
      } catch (e) {
        setError(plainError(e));
      } finally {
        setSurfacingId(null);
        await runScan(); // reflect the change (main also reloads the workstation)
      }
    },
    [api, runScan],
  );

  const ghosts = report?.ghostTracks ?? [];
  const staleClones = report?.deckState.perfClones.length ?? 0;

  return (
    <div className="space-y-4">
      <p className="text-xs text-gray-400">
        Finds tracks that are playing in the audio engine but missing from the UI — a sound you can hear
        but can&apos;t see, mute, or delete. Auto-recovery brings them back into their scene
        automatically; you can also scan and recover on demand.
      </p>

      {/* Auto-recover toggle */}
      <label className="flex items-center justify-between">
        <div>
          <span className="text-sm font-medium text-gray-100">Auto-recover out-of-sync tracks</span>
          <p className="text-xs text-gray-400 mt-1">
            Periodically surface tracks that have been playing-but-hidden for a while. Recommended.
          </p>
        </div>
        <input
          type="checkbox"
          checked={autoHeal}
          onChange={(e) => handleToggle(e.target.checked)}
          className="h-4 w-4 text-primary focus:ring-primary border-gray-700 rounded"
        />
      </label>

      {/* Manual scan */}
      <div className="border-t border-gray-700 pt-4">
        <button
          type="button"
          onClick={runScan}
          disabled={scanning}
          className="px-3 py-2 text-sm font-medium text-white bg-primary border border-transparent rounded hover:bg-primary-dark disabled:opacity-50"
        >
          {scanning ? 'Scanning…' : 'Scan now'}
        </button>

        {error && <p className="text-xs text-red-400 mt-2">{error}</p>}

        {report && (
          <div className="mt-3 space-y-3">
            {ghosts.length === 0 ? (
              <p className="text-xs text-gray-400">
                No out-of-sync tracks found. {report.healthyCount} healthy track(s) in sync.
              </p>
            ) : (
              <div className="space-y-2">
                <p className="text-xs font-medium text-gray-300">
                  {ghosts.length} track(s) playing but not shown in the UI:
                </p>
                {ghosts.map((g) => (
                  <div
                    key={g.engineId}
                    className="flex items-center justify-between p-2 bg-dark-bg border border-gray-700 rounded"
                  >
                    <div className="min-w-0">
                      <p className="text-sm text-gray-100 truncate">{g.name || '(unnamed)'}</p>
                      <p className="text-xs text-gray-400">
                        {g.sceneName ? `Scene: ${g.sceneName}` : 'Not in a scene'}
                        {g.muted ? ' · muted' : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSurface(g)}
                      disabled={!g.sceneId || surfacingId === g.engineId}
                      title={
                        g.sceneId
                          ? 'Add this track to the UI so you can mute or delete it'
                          : 'Cannot surface — this track is not in a scene'
                      }
                      className="ml-3 px-2 py-1 text-xs font-medium text-white bg-primary rounded hover:bg-primary-dark disabled:opacity-50 whitespace-nowrap"
                    >
                      {surfacingId === g.engineId ? 'Surfacing…' : 'Surface into UI'}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {staleClones > 0 && (
              <div className="p-2 bg-dark-bg border border-yellow-600/50 rounded">
                <p className="text-xs text-yellow-400">
                  A performance deck appears to be looping a stale render ({staleClones} leftover
                  clone{staleClones === 1 ? '' : 's'}). This isn&apos;t a track and can&apos;t be
                  surfaced — press Stop on the deck to clear it.
                </p>
              </div>
            )}

            <p className="text-[11px] text-gray-500">
              {report.healthyCount} healthy · {ghosts.length} ghost · {report.dbOrphans.length}{' '}
              missing-from-engine
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

export default TrackSyncPanel;
