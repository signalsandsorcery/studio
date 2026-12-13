/**
 * Scene levels (S-270, D-107: the web plays, shows and undoes them; the button
 * — "Match scene levels", S-321 — is the desktop's): the arrangement's scene
 * gains, each with what it is — a level match (on the scenes' overall
 * loudness, the default; or on the kicks: a scene's kick, or its overall
 * loudness without a clear one; stopped by a limit) or a hand-set level.
 * Playback here already uses them; undoing a match from the desktop is the
 * usual "changes from your Mac · Undo".
 */
import { formatGainDb, type ArrangementDoc, type SceneCatalog, type SceneGain, type SceneId } from '@signalsandsorcery/arranger-contract';

const lufs = (n: number): string => n.toFixed(1).replace('-', '−');

/** The scenes with a gain, in catalog order (then any the catalog doesn't know). */
export function sceneGainRows(doc: ArrangementDoc, catalog: SceneCatalog): Array<{ sceneId: SceneId; name: string; gain: SceneGain }> {
  const gains = doc.sceneGains ?? {};
  const order = new Map(catalog.scenes.map((s, i) => [s.id as string, i]));
  return (Object.entries(gains) as Array<[SceneId, SceneGain]>)
    .map(([sceneId, gain]) => ({ sceneId, name: catalog.scenes.find((s) => s.id === sceneId)?.name ?? sceneId, gain }))
    .sort((a, b) => (order.get(a.sceneId) ?? 1e9) - (order.get(b.sceneId) ?? 1e9) || (a.sceneId < b.sceneId ? -1 : 1));
}

/** One scene's gain in words, for its row. */
export function sceneGainWords(gain: SceneGain): string {
  const m = gain.match;
  if (!m) return gain.source === 'manual' ? 'set by hand' : 'a scene level';
  const on =
    m.matchOn === 'overall'
      ? `overall loudness ${lufs(m.measuredLufs)} → ${lufs(m.targetLufs)} LUFS`
      : m.basis === 'kick'
        ? `kick ${lufs(m.measuredLufs)} → ${lufs(m.targetLufs)} LUFS`
        : `${m.reason === 'low-confidence' ? 'kick unclear' : 'no kick'} — overall ${lufs(m.measuredLufs)} → ${lufs(m.targetLufs)} LUFS`;
  const limit = m.capped
    ? `; ${m.capped === 'cut' ? 'the cut limit' : m.capped === 'boost' ? 'the boost limit' : 'its headroom'} stopped it${m.residualDb !== undefined ? ` ${Math.abs(m.residualDb).toFixed(1)} dB ${m.residualDb > 0 ? 'under' : 'over'}` : ''}`
    : '';
  return `${on}${limit}`;
}

export function KickLevelsPanel({ doc, catalog }: { doc: ArrangementDoc; catalog: SceneCatalog }): JSX.Element {
  const rows = sceneGainRows(doc, catalog);
  return (
    <div className="kick-levels" data-sas-part="kick-levels">
      <p className="status">“Match scene levels” runs on the desktop — it listens to the stems. Its levels play here too.</p>
      {rows.length === 0 ? (
        <p className="status">No scene levels in this arrangement.</p>
      ) : (
        <ul className="kick-levels-list">
          {rows.map(({ sceneId, name, gain }) => (
            <li key={sceneId} data-scene-id={sceneId}>
              <strong>{name}</strong> <span className="kick-levels-gain">{formatGainDb(gain.gainDb)}</span> <span className="status">{sceneGainWords(gain)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
