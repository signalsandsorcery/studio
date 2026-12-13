/**
 * S-270 (Steve, D-106 / D-107) / S-321 (D-129) — the agent's "Match scene levels" and scene levels.
 *
 * ONE implementation with the arranger's button (services/arranger/kick-levels-runner.ts): the
 * stems are made fresh, every scene is measured (sas-audio-tool kick-profile: overall loudness, the
 * kick, peaks), the solver gives each scene ONE gain so every scene plays at the same perceived
 * loudness (matchOn 'overall', the default) or the same kick loudness ('kick'), and each matched
 * scene's LEVEL is set to it (D-167: the one value the scene card's fader, scene_set_level and
 * arrangement_set_scene_gain all move). Not undoable, like the bus volume. The tool keeps its S-270 name.
 */

import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import type { Remediation } from '../../shared/types/tool-result';
import { mkRemediation } from '../services/next-steps-engine';
import { clampSceneLevelDb, SCENE_LEVEL_MAX_DB, SCENE_LEVEL_MIN_DB } from '../services/scene-level-store';
import { findSceneBySelector, requireProjectAsync } from './lib/prerequisites';
import { legacyArrangementRefusal } from './lib/legacy-arrangement-refusal';

/** The runner's refusal as a tool failure: busy states are retryable, the rest name the fix. */
function refusal(code: string, message: string): { error: string; remediation: Remediation } {
  if (code === 'ARRANGEMENT_EMPTY') {
    return {
      error: message,
      remediation: mkRemediation('unsupported_value', {
        reason: 'This project has no arrangement yet.',
        fix: 'Run arrangement_start first.',
        cli: 'sas run arrangement_start',
        mcp: { tool: 'arrangement_start', args: {} },
      }),
    };
  }
  const busy = code === 'MEASURE_AFTER_PLAYBACK' || code === 'RENDER_IN_PROGRESS' || code === 'STEMS_NOT_READY';
  return {
    error: message,
    remediation: mkRemediation('unknown', {
      reason: message,
      ...(code === 'MEASURE_AFTER_PLAYBACK'
        ? { fix: 'Stop playback (dsl_stop / arrangement_stop), then call this again.' }
        : busy
          ? { fix: 'Retry in a moment.' }
          : {}),
      retryable: busy,
    }),
  };
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

export const arrangement_normalize_kick_levels: ToolDefinition = {
  name: 'arrangement_normalize_kick_levels',
  // S-591C: its job starts in the core handler (or, before, in the removed legacy body): declared, not walker-derived.
  asyncJob: true,
  scope: 'project',
  deferLoading: true,
  emits: ['scene:level-changed'],
  cli: {
    command: 'arrangement normalize-kicks',
    examples: [
      'sas run arrangement_normalize_kick_levels',
      'sas run arrangement_normalize_kick_levels -p matchOn=kick',
      'sas run arrangement_normalize_kick_levels -p apply=false',
      'sas run arrangement_normalize_kick_levels -p maxBoostDb=3 -p exclude=\'["Intro"]\'',
    ],
  },
  description: `"Match scene levels": one gain per scene so every scene plays at the same perceived loudness (matchOn overall, the default) or the same kick loudness (matchOn kick); never above the current peak ceiling; track balances inside a scene are untouched. The arranger's one button. Measures every scene from its layer stems and sets each scene's LEVEL (the scene card's fader; the same value scene_set_level sets, heard wherever the scene plays), as loud as they all allow without any scene peaking above the arrangement's loudest current pre-master peak (or ceilingDbtp, −1 dBTP by default, if that is higher — nothing plays hotter than it does today) or rising more than maxBoostDb. On kick, scenes with no kick or an unclear one are matched on overall loudness instead (flagged). Not undoable (like a fader): a matched scene's previous level is replaced — exclude a scene to keep a hand-set level; re-running replaces the previous match, it never stacks (a re-run in the other mode is a new match).

WHEN TO USE: "the chorus is louder than the verse", "even out the scene levels", "make every section equally loud" (overall); "the kick is louder in the chorus", "match the kicks" (matchOn kick). For a hand-set level on one scene use arrangement_set_scene_gain.
INPUTS: matchOn ("overall" default, or "kick"); apply (default true; false = dry run: measure and report, change nothing); maxBoostDb (default 6); maxCutDb (default 12, a positive number); ceilingDbtp (default −1: the LOWEST the peak ceiling can be — the ceiling is the arrangement's loudest current peak, or this, whichever is higher); exclude (scene names or ids left exactly as they are).
TIMING: stale layer stems render first (refused while playback runs: stop it, then retry). Then ~0.5 s per scene.
OUTPUTS: async job → { changes: { status: applied | already-matched | dry-run | no-kick (kick only) | empty, applied, match_on, target_lufs (the kick target, kick only), overall_target_lufs, summary, scenes: [{ scene, basis, kick_tracks, kick_lufs, overall_lufs, confidence, peak_dbtp, gain_db, flag }], not_measured?: [{ track, scene, reason: not-loaded (a loop of a scene not opened since the project was opened — open the scene, then call again) | no-stem (its stem did not render) }] } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      matchOn: { type: 'string', enum: ['overall', 'kick'], description: 'What to match: every scene\'s overall (perceived) loudness — the default — or the kick' },
      apply: { type: 'boolean', description: 'false = dry run (default true)' },
      maxBoostDb: { type: 'number', description: 'The most a scene may be raised, dB (default 6)' },
      maxCutDb: { type: 'number', description: 'The most a scene may be lowered, dB as a positive number (default 12)' },
      ceilingDbtp: { type: 'number', description: "The lowest the pre-master peak ceiling can be, dBTP (default −1); the ceiling is the arrangement's loudest current peak, or this, whichever is higher" },
      exclude: { type: 'array', items: { type: 'string' }, description: 'Scenes (names or ids) to leave exactly as they are' },
    },
    required: [],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_normalize_kick_levels';
    if (params.matchOn !== undefined && params.matchOn !== 'overall' && params.matchOn !== 'kick') {
      const remediation = mkRemediation('unsupported_value', { reason: 'matchOn must be "overall" (the default) or "kick".' });
      return { success: false, action, message: remediation.reason, error: 'invalid_match_on', remediation };
    }
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    // S-591C: the legacy arrangement runtime is gone (never buildable once the music DB was retired); this legacy
    // body is reached only with a bound legacy project, which never exists (the gate above refuses first).
    return legacyArrangementRefusal(action);
  },
};

export const arrangement_set_scene_gain: ToolDefinition = {
  name: 'arrangement_set_scene_gain',
  scope: 'project',
  deferLoading: true,
  emits: ['scene:level-changed'],
  cli: {
    command: 'arrangement scene-gain',
    examples: ['sas run arrangement_set_scene_gain -p scene=Chorus -p gainDb=-1.5', 'sas run arrangement_set_scene_gain -p scene=Chorus -p gainDb=null'],
  },
  description: `Set one scene's LEVEL by hand — the same value as the scene card's fader and scene_set_level (D-167: a scene has ONE level, heard wherever it plays: the scene editor, either deck, the arrangement, exports) — or reset it to 0 dB with gainDb=null. Not undoable (like a fader). A later arrangement_normalize_kick_levels overwrites it for any scene it matches — pass that scene in its exclude list to keep a hand-set level. Kept under its S-270 name; scene_set_level is the same action.

WHEN TO USE: "turn the whole chorus down 2 dB in the arrangement", "reset the verse's level".
INPUTS: scene (name or id); gainDb (${SCENE_LEVEL_MIN_DB} … +${SCENE_LEVEL_MAX_DB}; null resets to 0 dB).
OUTPUTS: { changes: { scene, scene_id, gain_db } }.`,
  inputSchema: {
    type: 'object',
    properties: {
      scene: { type: 'string', description: 'Scene name or id' },
      gainDb: { type: ['number', 'null'], description: `The scene's level in dB (${SCENE_LEVEL_MIN_DB} … +${SCENE_LEVEL_MAX_DB}); null resets it to 0 dB` },
    },
    required: ['scene', 'gainDb'],
  },
  async handler(params): Promise<OperationResult> {
    const action = 'arrangement_set_scene_gain';
    const projectGate = await requireProjectAsync(action);
    if (!projectGate.ok) return projectGate.errorResult;
    const scene = await findSceneBySelector(String(params.scene ?? ''), action);
    if (!scene.ok) return scene.errorResult;
    const gainDb = params.gainDb === null ? null : num(params.gainDb);
    if (gainDb === undefined || (gainDb !== null && (gainDb < SCENE_LEVEL_MIN_DB || gainDb > SCENE_LEVEL_MAX_DB))) {
      const remediation = mkRemediation('validation_failed', {
        reason: `gainDb must be a number between ${SCENE_LEVEL_MIN_DB} and +${SCENE_LEVEL_MAX_DB}, or null.`,
        fix: 'Pass gainDb=-2 (for example), or gainDb=null to reset it to 0 dB.',
      });
      return { success: false, action, message: remediation.reason, error: 'validation_failed', remediation };
    }
    const { setSceneGain } = await import('../services/arranger/kick-levels-runner');
    const reply = await setSceneGain(projectGate.project.id, scene.sceneId, gainDb, 'agent');
    if (!reply.ok) {
      const r = refusal(reply.errorCode, reply.userMessage);
      return { success: false, action, message: reply.userMessage, error: reply.errorCode, remediation: r.remediation };
    }
    const applied = gainDb === null ? null : clampSceneLevelDb(gainDb);
    return {
      success: true,
      action,
      message: applied === null || applied === 0 ? `Reset "${scene.sceneName}"'s level to 0 dB` : `"${scene.sceneName}" set to ${applied > 0 ? '+' : ''}${applied.toFixed(1)} dB`,
      changes: { scene: scene.sceneName, scene_id: scene.sceneId, gain_db: applied },
    };
  },
};

export const arrangementKickTools: ToolDefinition[] = [arrangement_normalize_kick_levels, arrangement_set_scene_gain];
