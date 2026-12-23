/**
 * S-636 (D-499 headless parity): the arrangement edit tools and the cloud draft tools on a core project.
 *
 *   - The shared tools (lib/core-shared-route.ts `CORE_SHARED_HANDLER_TOOLS`): their core handler is their one handler
 *     body. The registry runs it inside `runCoreRouted`, so `requireProject` binds the project from the core document
 *     and the arrangement tools' `target()` opens the core's arrangement (core-arrangement-store.ts): `getDoc`, one
 *     `applyOps` per edit pinned to the head the plan read, a playing arrangement re-cued in place. Same plans, same
 *     replies as on the legacy engine; the music DB and the legacy runtime are never touched.
 *   - `arrangement_set_scene_gain`: a scene's ONE level (D-167) is the core's scene strip, `mix.setLevel {strip:
 *     sceneId, levelDb}`; a playing arrangement is re-cued so it plays the new level.
 *   - S-704: `scene_set_level` (the scene card's fader) shares that body, with its own `levelDb` parameter and result.
 *
 *   - `arrangement_normalize_kick_levels` ("Match scene levels"): a job over core-scene-match.ts, the same body as the
 *     arranger's button.
 *
 * Not routed here: the cloud sync / push / share / status / Ableton tools (no sync or push pipeline runs on core
 * projects yet).
 */

import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import type { KickLevelsRequest } from '../../../shared/types/kick-levels.types';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { startAsyncJob } from '../../services/async-job-helper';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { submitCoreIntents } from '../../services/core-write-context';
import type { CoreWriteFailure } from '../../services/core-intents';
import { clampSceneLevelDb, SCENE_LEVEL_MAX_DB, SCENE_LEVEL_MIN_DB } from '../../services/scene-level-store';
import { coreProjectArrangementId } from '../../services/core-arrangement-doc';
import { followCoreArrangementEdit } from '../../services/core-arrangement-store';
import { coreFailureResult } from '../lib/core-tool-result';
import { findSceneBySelector } from '../lib/prerequisites';
import { arrangementEditInTurn } from '../../services/core-arrangement-store';
import { CORE_SHARED_HANDLER_TOOLS } from '../lib/core-shared-route';
import { endSceneCardDragUnlessCard } from '../../services/core-scene-level-ipc';

export type CoreArrangementEditToolHandler = (params: Record<string, unknown>) => Promise<OperationResult>;

/** The shared tool's definition (lazy: the tool modules load only when a core project calls one). */
async function sharedTool(name: string): Promise<ToolDefinition | undefined> {
  if (name.startsWith('arranger_')) {
    const { arrangerTools } = await import('../arranger-tools');
    return arrangerTools.find((t) => t.name === name);
  }
  const { arrangementEditTools } = await import('../arrangement-edit-tools');
  return arrangementEditTools.find((t) => t.name === name);
}

function shared(name: string): CoreArrangementEditToolHandler {
  return async (params: Record<string, unknown>): Promise<OperationResult> => {
    const tool = await sharedTool(name);
    if (!tool) {
      const remediation = mkRemediation('unsupported_value', { reason: `${name} has no shared handler.` });
      return { success: false, action: name, message: remediation.reason, error: 'unsupported_in_core_project', remediation };
    }
    // An agent's edit and the musician's own wait for each other; a read waits for nobody.
    const edits = name.startsWith('arrangement_') && name !== 'arrangement_get';
    return edits ? arrangementEditInTurn(() => tool.handler(params)) : tool.handler(params);
  };
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** The legacy tool's level refusal, word for word. */
function invalidGain(action: string): OperationResult {
  const remediation = mkRemediation('validation_failed', {
    reason: `gainDb must be a number between ${SCENE_LEVEL_MIN_DB} and +${SCENE_LEVEL_MAX_DB}, or null.`,
    fix: 'Pass gainDb=-2 (for example), or gainDb=null to reset it to 0 dB.',
  });
  return { success: false, action, message: remediation.reason, error: 'validation_failed', remediation };
}

/** "−3.0 dB" / "+1.5 dB" / "0 dB": scene-level-tools.ts `formatLevelDb`'s words (that module reads the music DB). */
function formatSceneLevelDb(levelDb: number): string {
  if (levelDb === 0) return '0 dB';
  return `${levelDb > 0 ? '+' : '−'}${Math.abs(levelDb).toFixed(1)} dB`;
}

/** The scene level both tools set, or a refusal (S-704: one body for arrangement_set_scene_gain and scene_set_level). */
type SceneLevelWrite =
  | { ok: true; sceneId: string; sceneName: string; levelDb: number; previousDb: number }
  | { ok: false; result: OperationResult };

/**
 * The scene's ONE level (D-167) through the core's scene strip: exactly one `mix.setLevel {strip: sceneId, levelDb}`,
 * then a playing arrangement re-cued at it. Never the music DB or scene-level-store. `levelDb` was validated by the
 * caller ([-60, +6] dB; clamped again here).
 */
async function writeCoreSceneLevel(action: string, selector: string, requestedDb: number): Promise<SceneLevelWrite> {
  const active = activeCoreDocument();
  if (!active) {
    const remediation = mkRemediation('no_project_bound', { reason: 'The project document is not loaded yet.', retryable: true });
    return { ok: false, result: { success: false, action, message: remediation.reason, error: 'project_not_loaded', remediation } };
  }
  const scene = await findSceneBySelector(selector, action);
  if (!scene.ok) return { ok: false, result: scene.errorResult };
  const place = findCoreScene(active.doc.project, scene.sceneId);
  if (!place) {
    const remediation = mkRemediation('scene_not_found', { reason: 'That scene is not in this project.' });
    return { ok: false, result: { success: false, action, message: remediation.reason, error: 'SCENE_NOT_FOUND', remediation } };
  }
  const previousDb = place.scene.levelDb;
  const levelDb = clampSceneLevelDb(requestedDb);
  // S-729 (R4): a set that is not the scene card's own coalesced send ends the card's drag (its next tick: a new gesture).
  endSceneCardDragUnlessCard(scene.sceneId);
  const w = await submitCoreIntents([{ command: 'mix.setLevel', params: { strip: scene.sceneId, levelDb } }]);
  if (!w.ok) return { ok: false, result: coreFailureResult(action, w as CoreWriteFailure, 'scene') };
  // The arrangement plays the scene levels it was planned with: a playing one is re-cued at the new level.
  const which = coreProjectArrangementId();
  if (which.ok) await followCoreArrangementEdit(which.arrangementId);
  return { ok: true, sceneId: scene.sceneId, sceneName: place.scene.name || scene.sceneName, levelDb, previousDb };
}

/** `arrangement_set_scene_gain` on core: the scene's level through the core's scene strip (D-167: one level). */
async function setSceneGain(params: Record<string, unknown>): Promise<OperationResult> {
  const action = 'arrangement_set_scene_gain';
  if (!activeCoreDocument()) {
    const remediation = mkRemediation('no_project_bound', { reason: 'The project document is not loaded yet.', retryable: true });
    return { success: false, action, message: remediation.reason, error: 'project_not_loaded', remediation };
  }
  const gainDb = params.gainDb === null ? null : num(params.gainDb);
  if (gainDb === undefined || (gainDb !== null && (gainDb < SCENE_LEVEL_MIN_DB || gainDb > SCENE_LEVEL_MAX_DB))) {
    // the scene is resolved first (its refusal wins), as before
    const scene = await findSceneBySelector(String(params.scene ?? ''), action);
    if (!scene.ok) return scene.errorResult;
    return invalidGain(action);
  }
  const w = await writeCoreSceneLevel(action, String(params.scene ?? ''), gainDb ?? 0);
  if (!w.ok) return w.result;
  const applied = gainDb === null ? null : w.levelDb;
  return {
    success: true,
    action,
    message: applied === null || applied === 0 ? `Reset "${w.sceneName}"'s level to 0 dB` : `"${w.sceneName}" set to ${applied > 0 ? '+' : ''}${applied.toFixed(1)} dB`,
    events: [makeDomainEvent('scene:level-changed', { sceneId: w.sceneId, levelDb: w.levelDb })],
    changes: { scene: w.sceneName, scene_id: w.sceneId, gain_db: applied },
  };
}

/**
 * S-704: `scene_set_level` on core (the scene card's fader, IPC scene:setLevel, and the agent tool): the same body as
 * arrangement_set_scene_gain, with its own parameter (`levelDb`), refusal words and result shape (`levelDb`,
 * `previousDb`). The legacy handler (scene-level-tools.ts, the DB's scene-level-store) never runs on a core project.
 */
async function setSceneLevel(params: Record<string, unknown>): Promise<OperationResult> {
  const action = 'scene_set_level';
  const levelDb = typeof params.levelDb === 'number' ? params.levelDb : Number(params.levelDb);
  if (params.levelDb === null || params.levelDb === undefined || params.levelDb === '' || !Number.isFinite(levelDb) || levelDb < SCENE_LEVEL_MIN_DB || levelDb > SCENE_LEVEL_MAX_DB) {
    const remediation = mkRemediation('validation_failed', {
      reason: `levelDb must be a number from ${SCENE_LEVEL_MIN_DB} to +${SCENE_LEVEL_MAX_DB} — got ${String(params.levelDb)}.`,
      fix: 'Pass levelDb=-3 (for example), or levelDb=0 for unity.',
    });
    return { success: false, action, message: remediation.reason, error: 'validation_failed', remediation, suggestion: remediationToSuggestion(remediation) };
  }
  const w = await writeCoreSceneLevel(action, String(params.scene ?? ''), levelDb);
  if (!w.ok) return w.result;
  return {
    success: true,
    action,
    message: `'${w.sceneName}' set to ${formatSceneLevelDb(w.levelDb)}`,
    changes: { sceneId: w.sceneId, sceneName: w.sceneName, levelDb: w.levelDb, previousDb: w.previousDb, engine: 'applied' },
    events: [makeDomainEvent('scene:level-changed', { sceneId: w.sceneId, levelDb: w.levelDb })],
  };
}

/** `arrangement_normalize_kick_levels` on core: measure every arranged scene, set each one's level. An async job. */
async function matchSceneLevels(params: Record<string, unknown>): Promise<OperationResult> {
  const action = 'arrangement_normalize_kick_levels';
  if (params.matchOn !== undefined && params.matchOn !== 'overall' && params.matchOn !== 'kick') {
    const remediation = mkRemediation('unsupported_value', { reason: 'matchOn must be "overall" (the default) or "kick".' });
    return { success: false, action, message: remediation.reason, error: 'invalid_match_on', remediation };
  }
  const active = activeCoreDocument();
  if (!active) {
    const remediation = mkRemediation('no_project_bound', { reason: 'The project document is not loaded yet.', retryable: true });
    return { success: false, action, message: remediation.reason, error: 'project_not_loaded', remediation };
  }
  const exclude: string[] = [];
  for (const sel of Array.isArray(params.exclude) ? params.exclude : []) {
    if (typeof sel !== 'string' || sel.trim() === '') continue;
    const scene = await findSceneBySelector(sel.trim(), action);
    if (!scene.ok) return scene.errorResult;
    exclude.push(scene.sceneId);
  }
  const [maxBoostDb, maxCutDb, ceilingDbtp] = [num(params.maxBoostDb), num(params.maxCutDb), num(params.ceilingDbtp)];
  const req: KickLevelsRequest = {
    apply: params.apply !== false,
    matchOn: params.matchOn === 'kick' ? 'kick' : 'overall',
    ...(maxBoostDb !== undefined ? { maxBoostDb } : {}),
    ...(maxCutDb !== undefined ? { maxCutDb } : {}),
    ...(ceilingDbtp !== undefined ? { ceilingDbtp } : {}),
    exclude,
  };
  return startAsyncJob(
    {
      toolName: action,
      metadata: { projectId: active.state.id, apply: req.apply },
      etaSeconds: { min: 2, max: 300 },
      blockingDownstream: ['arrangement_export'],
      resultLabel: 'scene levels',
    },
    async (reportProgress) => {
      const { matchCoreScenes } = await import('../../services/core-scene-match');
      const reply = await matchCoreScenes(req, 'agent', reportProgress);
      if (!reply.ok) {
        const { matchRefusal } = await import('../arrangement-kick-tools');
        return { ok: false, ...matchRefusal(reply.errorCode, reply.userMessage) };
      }
      const out = reply.data;
      reportProgress(100, out.summary);
      return {
        ok: true,
        data: {
          changes: {
            status: out.status,
            applied: out.status === 'applied',
            match_on: out.options.matchOn,
            summary: out.summary,
            target_lufs: out.kickTargetLufs,
            overall_target_lufs: out.overallTargetLufs,
            ceiling_dbtp: out.ceilingDbtp,
            scenes: out.rows.map((r) => ({
              scene: r.name,
              scene_id: r.sceneId,
              basis: r.basis,
              kick_tracks: r.kickLayers,
              kick_lufs: r.kickLufs,
              overall_lufs: r.overallLufs,
              confidence: r.confidence,
              peak_dbtp: r.peakDbtp,
              gain_db: r.gainDb,
              flag: r.reason ?? r.capped ?? null,
            })),
          },
        },
      };
    }
  );
}

export const CORE_ARRANGEMENT_EDIT_TOOL_HANDLERS: Readonly<Record<string, CoreArrangementEditToolHandler>> = {
  ...Object.fromEntries([...CORE_SHARED_HANDLER_TOOLS].map((name): [string, CoreArrangementEditToolHandler] => [name, shared(name)])),
  arrangement_set_scene_gain: setSceneGain,
  scene_set_level: setSceneLevel,
  arrangement_normalize_kick_levels: matchSceneLevels,
};
