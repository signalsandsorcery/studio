/**
 * J2 (S-871, D-499 headless parity): `import_track_from_scene` on a project of the engine core. The legacy reply,
 * from the document: the source scene and the destination (named, else loop-a's active scene) by the scene selector,
 * the track inside the SOURCE scene only (an exact id, else its name or role through the resolver, an ambiguous one a
 * clarification), v1's gate (core-track-import.ts `coreImportGate`), then the copy as ONE undo step
 * (`coreCopyTrackIntoScene`: the core's track.copyToScene, placed, named, its provenance, audio and tiling). No music
 * DB (D-488); the legacy handler (track-import-tools.ts) never runs here.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { RemediationCategory } from '../../../shared/types/tool-result';
import { makeDomainEvent, type TrackKind } from '../../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { resolveTrack, type TrackCandidate } from '../../services/entity-resolver';
import { coreScenes, findCoreScene, type CoreScene, type CoreTrack } from '../../services/core-document';
import { coreTrackRole } from '../../services/core-meta';
import { coreCopyTrackIntoScene, coreImportGate, coreTrackImportKind } from '../../services/core-track-import';
import { coreHostingKit } from '../../services/core-plugin-hosting';
import { coreFailureResult } from '../lib/core-tool-result';
import { findSceneBySelector } from '../lib/prerequisites';
import { coreDocOr } from './core-panel-route';

const ACTION = 'import_track_from_scene';

function fail(
  category: RemediationCategory,
  message: string,
  opts?: { error?: string; fix?: string; changes?: Record<string, unknown>; clarification?: OperationResult['clarification'] }
): OperationResult {
  const remediation = mkRemediation(category, { reason: message, ...(opts?.fix ? { fix: opts.fix } : {}) });
  return {
    success: false,
    action: ACTION,
    message,
    error: opts?.error ?? message,
    remediation,
    suggestion: remediationToSuggestion(remediation),
    ...(opts?.clarification ? { clarification: opts.clarification } : {}),
    ...(opts?.changes ? { changes: opts.changes } : {}),
  };
}

/** The track in the source scene only (v1's `resolveSourceTrack`): an exact id wins, else the resolver, scene-scoped. */
function sourceTrack(scene: CoreScene, selector: string): { ok: true; track: CoreTrack } | { ok: false; result: OperationResult } {
  const sel = selector.trim();
  if (!sel) return { ok: false, result: fail('track_not_found', 'A track selector is required.', { fix: 'Pass the name or id of a track in the source scene.' }) };
  if (scene.tracks.length === 0) return { ok: false, result: fail('track_not_found', 'The source scene has no importable tracks.', { fix: 'Pick a scene that has at least one track.' }) };
  const exact = scene.tracks.find((t) => t.id === sel);
  if (exact) return { ok: true, track: exact };
  // a name the scene holds exactly once (the drawer and the CLI pass the name as shown)
  const named = scene.tracks.filter((t) => t.name.toLowerCase() === sel.toLowerCase());
  if (named.length === 1 && named[0]) return { ok: true, track: named[0] };
  const candidates: TrackCandidate[] = scene.tracks.map((t) => ({ id: t.id, name: t.name || t.id, role: coreTrackImportKind(t) === 'midi' ? coreTrackRole(t) : null }));
  const r = resolveTrack({ selector: sel }, candidates);
  if (r.status === 'resolved' && r.match) {
    const hit = scene.tracks.find((t) => t.id === r.match?.id);
    if (hit) return { ok: true, track: hit };
  }
  if (r.status === 'ambiguous' && r.candidates) {
    const options = r.candidates.map((c) => ({
      label: c.candidate.role ? `${c.candidate.name} (${c.candidate.role})` : c.candidate.name,
      detail: `id: ${c.candidate.id}`,
      cli: `sas run ${ACTION} -p sourceSceneId=${scene.id} -p trackId=${c.candidate.id}`,
      mcp: { tool: ACTION, args: { sourceSceneId: scene.id, trackId: c.candidate.id } },
    }));
    return {
      ok: false,
      result: fail('clarification_needed', `'${sel}' matches ${r.candidates.length} tracks in the source scene.`, {
        fix: 'Pick one of the offered options.',
        clarification: { question: 'Which track did you mean?', options },
      }),
    };
  }
  const names = candidates.map((c) => c.name).join(', ');
  return { ok: false, result: fail('track_not_found', `Track '${sel}' was not found in the source scene.`, { fix: `Available: ${names}.` }) };
}

const importTrackFromScene = async (params: Record<string, unknown>): Promise<OperationResult> => {
  const d = coreDocOr(ACTION);
  if (!d.ok) return d.fail;
  const doc = d.doc;
  const sourceSel = String(params.sourceSceneId ?? '').trim();
  if (!sourceSel) return fail('scene_not_found', 'sourceSceneId is required.', { fix: 'Pass the scene to import from.' });
  const src = await findSceneBySelector(sourceSel, ACTION);
  if (!src.ok) return src.errorResult;
  const active = doc.session.decks['loop-a'].activeSceneId ?? coreScenes(doc.project)[0]?.scene.id ?? '';
  const destSel = String(params.destSceneId ?? active).trim();
  if (!destSel) return fail('no_active_scene', 'No destination scene — bind an active scene or pass destSceneId.', { fix: 'Activate a scene, then retry.' });
  const dst = await findSceneBySelector(destSel, ACTION);
  if (!dst.ok) return dst.errorResult;
  const sourceScene = findCoreScene(doc.project, src.sceneId)?.scene;
  const dest = findCoreScene(doc.project, dst.sceneId)?.scene;
  if (!sourceScene || !dest) return fail('scene_not_found', 'The scene is not in the project.');
  if (sourceScene.id === dest.id) return fail('unsupported_value', 'Source and destination are the same scene.', { fix: 'Pick a different source scene to import from (to copy a track inside its scene, use panel_duplicate_track).' });

  const found = sourceTrack(sourceScene, String(params.trackId ?? ''));
  if (!found.ok) return found.result;
  const track = found.track;
  const kind = coreTrackImportKind(track);
  const role = kind === 'midi' ? coreTrackRole(track) : null;
  const gate = coreImportGate(doc, track, sourceScene, dest);
  if (!gate.allowed) {
    return fail('unsupported_value', gate.reason ?? 'This track cannot be imported into the destination scene.', {
      changes: { sourceSceneId: sourceScene.id, destSceneId: dest.id, role },
    });
  }
  const owner = typeof params.pluginId === 'string' && params.pluginId.trim() !== '' ? params.pluginId.trim() : coreHostingKit.ownerOf(track);
  const r = await coreCopyTrackIntoScene({ source: track, sourceScene, dest, owner, gate });
  if (!r.ok) {
    const f = r.failure;
    if ('ok' in f) {
      const out = coreFailureResult(ACTION, f, 'track');
      return r.stage === 'place' ? { ...out, message: `${out.message} (the copy was taken out again; nothing was imported)` } : out;
    }
    return fail('engine_unreachable', 'Failed to import the track; no changes were made.', { error: f.error, fix: 'Retry in a moment; if it persists, reopen the project.' });
  }
  const eventKind: TrackKind = kind === 'midi' ? 'synth' : kind;
  return {
    success: true,
    action: ACTION,
    message: `Imported '${track.name}' into the scene${r.tiled ? ` (tiled ×${r.tileFactor})` : ''}`,
    targets: [{ index: 0, name: track.name, guid: r.trackId }],
    changes: {
      trackId: r.trackId,
      trackGuid: r.trackId,
      trackDbId: r.trackId,
      displayName: r.name,
      sceneId: dest.id,
      role: role ?? undefined,
      tiled: r.tiled,
      tileFactor: r.tileFactor,
      sourceTrackId: track.id,
      sourceSceneId: sourceScene.id,
      contentType: kind,
      ...(owner ? { owner } : {}),
    },
    guid: r.trackId,
    suggestion: 'Use dsl_shuffle_preset to swap the imported sound, or dsl_generate_midi to re-roll the part. The copy is independent of the original.',
    events: [
      makeDomainEvent('track:created', {
        sceneId: dest.id,
        trackId: r.trackId,
        engineTrackId: r.trackId,
        role: role ?? undefined,
        displayName: r.name,
        kind: eventKind,
      }),
    ],
  };
};

export const CORE_TRACK_IMPORT_TOOL_HANDLERS: Readonly<Record<string, (params: Record<string, unknown>) => Promise<OperationResult>>> = {
  import_track_from_scene: importTrackFromScene,
};
