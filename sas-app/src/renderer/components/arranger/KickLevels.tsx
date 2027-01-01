/**
 * S-270 (Steve, D-106 / D-107) / S-321 (D-129) — "Match scene levels", the arranger's one button.
 *
 * One click measures every scene from the stems (main: kick-match-service) and gives each scene ONE
 * gain so every scene plays at the same perceived loudness (Match on: Overall loudness, the default)
 * or the same kick loudness (Match on: Kick — the confident kick scenes exactly at the loudest level
 * they all allow, the rest on overall loudness); the tracks' balance inside a scene is never touched.
 * D-167: each matched scene's LEVEL is set — the one value its scene card's fader shows (not
 * undoable, like a fader; exclude a scene to keep a hand-set level). The result line says what moved,
 * with Details. Details: the mode; per scene its matched level, gain, headroom and notes (the kick
 * layers on Kick); exclude / reset per row; the boost / cut limits (a change re-solves at once);
 * "Hear without" bypasses the scene levels in arrangement playback only.
 */

import React, { useCallback, useRef, useState } from 'react';
import type { KickLevelsMatchOn, KickLevelsOutcome, KickLevelsRequest, KickLevelsRow, KickLevelsUnmeasured } from '../../../shared/types/kick-levels.types';
import { plainError } from '../../../shared/plain-error';

type KickLevelsApi = Pick<Window['electronAPI']['arrangement'], 'normalizeKickLevels'> & Partial<Pick<Window['electronAPI']['arrangement'], 'setSceneGain' | 'setSceneGainsBypassed'>>;

function kickLevelsApi(): KickLevelsApi | null {
  const api = window.electronAPI?.arrangement as KickLevelsApi | undefined;
  return api?.normalizeKickLevels ? api : null;
}

const db = (n: number | null): string => (n === null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(1)}`.replace('-', '−'));
const lufs = (n: number | null): string => (n === null ? '—' : n.toFixed(1).replace('-', '−'));

/** One not-measured layer, said plainly: what it is and what to do. */
function unmeasuredOf(u: KickLevelsUnmeasured): string {
  return u.reason === 'not-loaded'
    ? `“${u.name}” (${u.scene}) — not loaded since the project opened, so the arrangement leaves it out; open “${u.scene}”, then match again`
    : `“${u.name}” (${u.scene}) — its stem didn't render`;
}

function noteOf(row: KickLevelsRow, matchOn: KickLevelsMatchOn): string {
  const parts: string[] = [];
  if (row.basis === 'overall' && matchOn === 'kick') parts.push(row.reason === 'low-confidence' ? 'kick unclear — matched on overall loudness' : 'no kick — matched on overall loudness');
  if (row.basis === 'excluded') parts.push(row.reason === 'unmeasured' ? 'not measured' : 'excluded');
  if (row.capped) {
    const limit = row.capped === 'cut' ? 'cut limit' : row.capped === 'boost' ? 'boost limit' : 'headroom';
    parts.push(`${row.residualDb !== undefined ? `${Math.abs(row.residualDb).toFixed(1)} dB ${row.residualDb > 0 ? 'under' : 'over'} — ` : ''}${limit}`);
  }
  if (row.stale) parts.push('levels changed since');
  return [...parts, ...row.notes].join(' · ');
}

export interface KickLevelsControlProps {
  /** The arrangement can't be measured now (none built / no project). */
  disabled?: boolean;
  /** Levels applied / reset (an older scene gain may have been absorbed): the editor re-reads the arrangement. */
  onApplied?: () => void;
}

export function KickLevelsControl({ disabled, onApplied }: KickLevelsControlProps): React.ReactElement | null {
  const api = kickLevelsApi();
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<KickLevelsOutcome | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState(false);
  const [hearWithout, setHearWithout] = useState(false);
  const [limits, setLimits] = useState<{ maxBoostDb: number; maxCutDb: number }>({ maxBoostDb: 6, maxCutDb: 12 });
  const [exclude, setExclude] = useState<string[]>([]);
  const [matchOn, setMatchOn] = useState<KickLevelsMatchOn>('overall');

  const measuring = useRef(false);
  const waiting = useRef<KickLevelsRequest | null>(null);
  const run = useCallback(
    async (req: KickLevelsRequest): Promise<void> => {
      if (!api?.normalizeKickLevels) return;
      const asked = { apply: true, matchOn, ...limits, exclude, ...req };
      // One measurement at a time: a change made meanwhile waits, and the last one is what is done.
      if (measuring.current) {
        waiting.current = asked;
        return;
      }
      measuring.current = true;
      setRunning(true);
      setError(null);
      try {
        for (let now: KickLevelsRequest | null = asked; now; now = waiting.current) {
          waiting.current = null;
          const reply = await api.normalizeKickLevels(now);
          if (reply.ok && reply.data.status === 'applied') onApplied?.();
          if (waiting.current) continue;
          if (reply.ok) setOutcome(reply.data);
          else setError(plainError(reply.userMessage ?? reply.error, "Couldn't match the scene levels."));
        }
      } finally {
        measuring.current = false;
        waiting.current = null;
        setRunning(false);
      }
    },
    [api, matchOn, limits, exclude, onApplied]
  );

  const toggleHearWithout = useCallback(async (): Promise<void> => {
    if (!api?.setSceneGainsBypassed) return;
    const next = !hearWithout;
    const reply = await api.setSceneGainsBypassed(next);
    if (reply.ok) setHearWithout(next);
  }, [api, hearWithout]);

  const resetRow = useCallback(
    async (sceneId: string): Promise<void> => {
      if (!api?.setSceneGain) return;
      const reply = await api.setSceneGain(sceneId, null);
      if (reply.ok) {
        onApplied?.();
        await run({ apply: false });
      }
    },
    [api, run, onApplied]
  );

  // The table shows what the result was matched on (the select may have changed since).
  const shownOn: KickLevelsMatchOn = outcome?.options.matchOn ?? matchOn;

  if (!api) return null;
  return (
    <div className="relative flex items-center gap-1.5 min-w-0 flex-shrink" data-testid="kick-levels">
      <button
        data-testid="kick-levels-run"
        disabled={disabled || running}
        className="px-2 py-0.5 rounded text-[11px] border border-sas-border text-sas-muted hover:text-sas-text disabled:opacity-40 flex-shrink-0"
        title={
          matchOn === 'kick'
            ? "Match the kick's loudness across every scene, as loud as they all allow without any scene peaking above the arrangement's loudest peak today (or −1 dBTP, if that is higher): nothing plays hotter than it does now. Scenes without a clear kick are matched on overall loudness. One level per scene (its card's fader) — the tracks' balance inside it is untouched. Replaces each matched scene's level: exclude a scene to keep it."
            : "Make every scene play at the same perceived loudness, as loud as they all allow without any scene peaking above the arrangement's loudest peak today (or −1 dBTP, if that is higher): nothing plays hotter than it does now. One level per scene (its card's fader) — the tracks' balance inside it is untouched. Replaces each matched scene's level: exclude a scene to keep it. (Details: match on the kick instead.)"
        }
        onClick={(): void => void run({ apply: true })}
      >
        {running ? 'Measuring scenes…' : 'Match scene levels'}
      </button>
      {error && (
        <span className="text-[11px] text-sas-danger truncate" data-testid="kick-levels-error">
          {error}
        </span>
      )}
      {outcome && !running && (
        <span className="flex items-center gap-1.5 min-w-0 text-[11px] text-sas-muted" data-testid="kick-levels-result">
          <span className="truncate" title={outcome.summary}>
            {outcome.summary}
          </span>
          <button className="underline flex-shrink-0" data-testid="kick-levels-details" onClick={(): void => setDetails(!details)}>
            Details
          </button>
        </span>
      )}
      {details && outcome && (
        <div
          className="absolute right-0 top-full mt-1 z-30 w-[34rem] max-w-[90vw] rounded border border-sas-border bg-sas-panel p-2 text-[11px] text-sas-text shadow-lg"
          data-testid="kick-levels-panel"
        >
          {(outcome.notMeasured ?? []).length > 0 && (
            <div className="mb-2 text-sas-brass" data-testid="kick-levels-not-measured">
              {(outcome.notMeasured ?? []).length} layer{(outcome.notMeasured ?? []).length === 1 ? '' : 's'} not measured:{' '}
              {(outcome.notMeasured ?? []).map(unmeasuredOf).join('; ')}
            </div>
          )}
          <label className="flex items-center gap-1 mb-2 text-sas-muted" title="What every scene is matched on: its whole perceived loudness, or its kick">
            Match on:
            <select
              data-testid="kick-levels-match-on"
              className="bg-sas-bg border border-sas-border rounded px-1 text-sas-text"
              value={matchOn}
              onChange={(e: React.ChangeEvent<HTMLSelectElement>): void => {
                const next: KickLevelsMatchOn = e.target.value === 'kick' ? 'kick' : 'overall';
                setMatchOn(next);
                void run({ apply: true, matchOn: next });
              }}
            >
              <option value="overall">Overall loudness</option>
              <option value="kick">Kick</option>
            </select>
          </label>
          <table className="w-full tabular-nums">
            <thead className="text-sas-muted">
              <tr>
                <th className="text-left font-normal">Scene</th>
                {shownOn === 'kick' && <th className="text-left font-normal">Kick</th>}
                <th className="text-right font-normal" data-testid="kick-levels-level-head">
                  {shownOn === 'kick' ? 'Kick' : 'Loudness'}
                </th>
                <th className="text-right font-normal">Gain</th>
                <th className="text-right font-normal">Headroom</th>
                <th className="text-left font-normal pl-2">Note</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {outcome.rows.map((row: KickLevelsRow) => (
                <tr key={row.sceneId} data-testid={`kick-levels-row-${row.sceneId}`}>
                  <td className="truncate max-w-[7rem]">{row.name}</td>
                  {shownOn === 'kick' && (
                    <td className="truncate max-w-[7rem]" title={row.kickLayers.join(', ')}>
                      {row.kickLayers[0] ?? '—'}
                    </td>
                  )}
                  <td className="text-right" data-testid={`kick-levels-level-${row.sceneId}`}>
                    {lufs(shownOn === 'kick' ? row.kickLufs : row.overallLufs)}
                  </td>
                  <td className="text-right">{db(row.currentGainDb)}</td>
                  <td className="text-right">{db(row.headroomDb)}</td>
                  <td className="pl-2 text-sas-muted truncate max-w-[10rem]" title={noteOf(row, shownOn)}>
                    {noteOf(row, shownOn)}
                  </td>
                  <td className="whitespace-nowrap text-right">
                    <label className="mr-1" title="Leave this scene exactly as it is">
                      <input
                        type="checkbox"
                        data-testid={`kick-levels-exclude-${row.sceneId}`}
                        checked={exclude.includes(row.sceneId)}
                        onChange={(): void => {
                          const next = exclude.includes(row.sceneId) ? exclude.filter((s: string) => s !== row.sceneId) : [...exclude, row.sceneId];
                          setExclude(next);
                          void run({ apply: true, exclude: next });
                        }}
                      />{' '}
                      excl.
                    </label>
                    {row.currentGainDb !== null && (
                      <button className="underline disabled:opacity-40" disabled={running} data-testid={`kick-levels-reset-${row.sceneId}`} onClick={(): void => void resetRow(row.sceneId)}>
                        reset
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex items-center gap-3 mt-2 text-sas-muted">
            {(['maxBoostDb', 'maxCutDb'] as const).map((key) => (
              <label key={key} className="flex items-center gap-1">
                {key === 'maxBoostDb' ? 'Max boost +' : 'Max cut −'}
                <input
                  type="number"
                  min={0}
                  max={24}
                  step={0.5}
                  data-testid={`kick-levels-${key}`}
                  className="w-12 bg-sas-bg border border-sas-border rounded px-1"
                  value={limits[key]}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>): void => {
                    const value = Number(e.target.value);
                    if (!Number.isFinite(value) || value < 0) return;
                    const next = { ...limits, [key]: value };
                    setLimits(next);
                    void run({ apply: true, ...next });
                  }}
                />
                dB
              </label>
            ))}
            <label className="flex items-center gap-1 ml-auto" title="Play the arrangement without the scene levels (playback only; nothing changes)">
              <input type="checkbox" data-testid="kick-levels-hear-without" checked={hearWithout} onChange={(): void => void toggleHearWithout()} />
              Hear without
            </label>
          </div>
        </div>
      )}
    </div>
  );
}
