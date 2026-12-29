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
          setError(`"${ghost.name}" was not brought back. ${plainError(res.reason || res.error)}`);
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
      <p className="text-xs text-sas-muted leading-relaxed">
        Finds tracks that are playing in the audio engine but missing from the UI — a sound you can hear
        but can&apos;t see, mute, or delete. Auto-recovery brings them back into their scene
        automatically; you can also scan and recover on demand.
      </p>

      {/* Auto-recover toggle */}
      <label className="flex items-center justify-between gap-3 cursor-pointer">
        <div>
          <span className="text-sm font-medium text-sas-text">Auto-recover out-of-sync tracks</span>
          <p className="text-xs text-sas-muted mt-1">
            Periodically surface tracks that have been playing-but-hidden for a while. Recommended.
          </p>
        </div>
        <input
          type="checkbox"
          checked={autoHeal}
          onChange={(e) => handleToggle(e.target.checked)}
        />
      </label>

      {/* Manual scan */}
      <div className="border-t border-sas-border/70 pt-4">
        <button
          type="button"
          onClick={runScan}
          disabled={scanning}
          className="px-3.5 py-1.5 text-xs font-mono font-semibold text-sas-bg bg-sas-accent rounded hover:bg-sas-accent-hover disabled:opacity-50 transition-colors"
        >
          {scanning ? 'Scanning…' : 'Scan now'}
        </button>

        {error && <p className="text-xs text-sas-danger mt-2">{error}</p>}

        {report && (
          <div className="mt-3 space-y-3">
            {ghosts.length === 0 ? (
              <p className="text-xs text-sas-muted">
                No out-of-sync tracks found. {report.healthyCount} healthy track(s) in sync.
              </p>
            ) : (
              <div className="space-y-2">
                <p className="text-xs font-medium text-sas-text">
                  {ghosts.length} track(s) playing but not shown in the UI:
                </p>
                {ghosts.map((g) => (
                  <div
                    key={g.engineId}
                    className="flex items-center justify-between p-2.5 bg-sas-panel border border-sas-border rounded"
                  >
                    <div className="min-w-0">
                      <p className="text-sm text-sas-text truncate">{g.name || '(unnamed)'}</p>
                      <p className="text-xs text-sas-muted">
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
                      className="ml-3 px-2.5 py-1 text-xs font-mono font-semibold text-sas-bg bg-sas-accent rounded hover:bg-sas-accent-hover disabled:opacity-50 whitespace-nowrap"
                    >
                      {surfacingId === g.engineId ? 'Surfacing…' : 'Surface into UI'}
                    </button>
                  </div>
                ))}
              </div>
            )}

            {staleClones > 0 && (
              <div className="p-2.5 bg-sas-panel border border-sas-brass/50 rounded">
                <p className="text-xs text-sas-brass">
                  A performance deck appears to be looping a stale render ({staleClones} leftover
                  clone{staleClones === 1 ? '' : 's'}). This isn&apos;t a track and can&apos;t be
                  surfaced — press Stop on the deck to clear it.
                </p>
              </div>
            )}

            <p className="text-[11px] font-mono text-sas-muted">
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
