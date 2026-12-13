/**
 * S-374 (D-166): `scene_set_level` — a whole scene's level, the agent twin of the scene card's fader.
 * Steve: "proportionally increase/decrease the volume of an entire scene relative to other scenes".
 *
 * The scene card's IPC (`scene:setLevel`) runs this same tool (provenance 'user'), so both surfaces
 * share one path: scene-level-service writes the DB and pushes the level to every player.
 */
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { makeDomainEvent } from '../../shared/types/domain-events';
import { mkRemediation, remediationToSuggestion } from '../services/next-steps-engine';
import { dbSceneIdFromAnyId } from '../services/scene-service';
import { SCENE_LEVEL_MAX_DB, SCENE_LEVEL_MIN_DB } from '../services/scene-level-store';
import { findSceneBySelector, requireProjectAsync } from './lib/prerequisites';
import { APP_DISPLAY_NAME } from '../../shared/constants/app-display-name';

const ACTION = 'scene_set_level';

/** "−3.0 dB" / "+1.5 dB" / "0 dB". */
export function formatLevelDb(levelDb: number): string {
  if (levelDb === 0) return '0 dB';
  return `${levelDb > 0 ? '+' : '−'}${Math.abs(levelDb).toFixed(1)} dB`;
}

// The scene's label came from the retired music DB (D-672); scene_set_level is core-routed on a core project.
function sceneLabel(_projectId: string, _sceneId: string): string {
  throw new LegacyDatabaseRetiredError('scene_set_level: scene label');
}

export const scene_set_level: ToolDefinition = {
  name: 'scene_set_level', // S-704: a literal, so the tool-source scanners (core classification, prerequisite graph) see it
  emits: ['scene:level-changed'],
  cli: {
    command: 'scene set-level',
    examples: ['sas run scene_set_level -p scene=Chorus -p levelDb=-3', 'sas run scene_set_level -p scene=Verse -p levelDb=0'],
  },
  description: `Set a whole scene's LEVEL in dB — one gain for everything in the scene, heard everywhere it plays: the scene editor, the decks, the arrangement, scene WAV exports and Ableton exports. The tracks' balance and the panel buses inside the scene are untouched (the level sits after them, like the scene card's fader). 0 dB is unity.

WHEN TO USE: "turn the whole chorus down 3 dB", "make the intro quieter than the drop", "reset the verse's level".
WHEN NOT TO USE: One track's level is dsl_track_volume; one panel's bus is dsl_bus_volume. Evening out every scene is arrangement_normalize_kick_levels ("Match scene levels" — it sets these same levels; arrangement_set_scene_gain is this same action under its older name).
INPUTS: scene (name or id), levelDb (${SCENE_LEVEL_MIN_DB} … +${SCENE_LEVEL_MAX_DB}; 0 = unity) — the level the scene plays at.
OLDER PROJECTS: a scene whose arrangement still holds an older "Match scene levels" gain plays at its level PLUS that gain in the arrangement (sas_inspect_scene: legacyArrangementGainDb); setting the level absorbs it (absorbedLegacyDb in the result), after which the scene has one level.
OUTPUTS: { changes: { sceneId, sceneName, levelDb, previousDb, engine, absorbedLegacyDb? } } and emits scene:level-changed. sas_inspect_scene reports a scene's levelDb.`,
  inputSchema: {
    type: 'object',
    properties: {
      scene: { type: 'string', description: 'Scene selector — name, engine sceneId or DB UUID' },
      levelDb: { type: 'number', description: `Level in dB (${SCENE_LEVEL_MIN_DB} … +${SCENE_LEVEL_MAX_DB}; 0 = unity)` },
    },
    required: ['scene', 'levelDb'],
  },
  async handler(params): Promise<OperationResult> {
    const levelDb = typeof params.levelDb === 'number' ? params.levelDb : Number(params.levelDb);
    if (params.levelDb === null || params.levelDb === '' || !Number.isFinite(levelDb) || levelDb < SCENE_LEVEL_MIN_DB || levelDb > SCENE_LEVEL_MAX_DB) {
      const remediation = mkRemediation('validation_failed', {
        reason: `levelDb must be a number from ${SCENE_LEVEL_MIN_DB} to +${SCENE_LEVEL_MAX_DB} — got ${String(params.levelDb)}.`,
        fix: 'Pass levelDb=-3 (for example), or levelDb=0 for unity.',
      });
      return { success: false, action: ACTION, message: remediation.reason, error: 'validation_failed', remediation, suggestion: remediationToSuggestion(remediation) };
    }

    const projectGate = await requireProjectAsync(ACTION);
    if (!projectGate.ok) return projectGate.errorResult;
    const projectId = projectGate.project.id;

    // The scene card names the DB id (one DB read); anything else goes through the selector.
    const selector = String(params.scene ?? '');
    let sceneId = selector ? dbSceneIdFromAnyId(selector, projectId) : null;
    if (!sceneId) {
      const resolved = await findSceneBySelector(selector, ACTION);
      if (!resolved.ok) return resolved.errorResult;
      sceneId = resolved.dbSceneId ?? dbSceneIdFromAnyId(resolved.sceneId, projectId) ?? dbSceneIdFromAnyId(resolved.sceneName, projectId);
      if (!sceneId) {
        const remediation = mkRemediation('scene_not_found', { reason: `Scene '${resolved.sceneName}' has no row in this project.` });
        return { success: false, action: ACTION, message: remediation.reason, error: 'scene_not_found', remediation };
      }
    }

    const { getSceneLevelService } = await import('../services/scene-level-service');
    const result = await getSceneLevelService().setLevel(sceneId, levelDb);
    if (!result.ok) {
      const category =
        result.reason === 'unsupported' ? 'unsupported_value' : result.reason === 'no_project' ? 'no_project_bound' : result.reason === 'failed' ? 'unknown' : 'scene_not_found';
      const remediation = mkRemediation(category, {
        reason: result.message,
        ...(result.reason === 'unsupported' ? { fix: `Update ${APP_DISPLAY_NAME}: this audio engine predates scene levels.` } : {}),
      });
      return { success: false, action: ACTION, message: result.message, error: result.reason, remediation, suggestion: remediationToSuggestion(remediation) };
    }

    const sceneName = sceneLabel(projectId, sceneId);
    return {
      success: true,
      action: ACTION,
      message: `'${sceneName}' set to ${formatLevelDb(result.levelDb)}`,
      changes: {
        sceneId,
        sceneName,
        levelDb: result.levelDb,
        previousDb: result.previousDb,
        engine: result.engine,
        ...(result.absorbedLegacyDb !== undefined ? { absorbedLegacyDb: result.absorbedLegacyDb } : {}),
      },
      events: [makeDomainEvent('scene:level-changed', { sceneId, levelDb: result.levelDb })],
    };
  },
};
