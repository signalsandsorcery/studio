/**
 * S-592 (D-475): `dsl_animate_list` / `_add` / `_update` / `_remove` on a project of the engine core. Tool = panel: the
 * handlers are the legacy tools' own (animate-tools.ts `animateToolHandlers`), so each one makes the SAME host calls the
 * Animate panel makes (`getAnimateState`, `setAnimation`, `removeAnimation`, which core-animate.ts serves on the core's
 * plugin.setMotion / plugin.setSidechain / track.setVolumeAutomation). Only the env differs: the scene is the document's
 * loop-a scene, and a selector resolves (through the prerequisites helpers, which S3 routes to the document) to the
 * document's track id, which is the id an AnimationSpec addresses on these projects. Nothing here reads the music DB.
 * `dsl_sweep` (an external plugin's parameter automation) stays refused on core projects (D-436).
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { mkRemediation } from '../../services/next-steps-engine';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { findTrackBySelector } from '../lib/prerequisites';
import { animateToolHandlers, noSelectorsResult, selectorList, type AnimateToolEnv } from '../animate-tools';

const CORE_ENV: AnimateToolEnv = {
  async scene(action) {
    const a = activeCoreDocument();
    if (!a) {
      return {
        ok: false,
        errorResult: { success: false, action, message: 'The project document is not loaded yet.', error: 'not_loaded', remediation: mkRemediation('engine_unreachable', { retryable: true }) },
      };
    }
    const sceneId = a.doc.session.decks['loop-a'].activeSceneId;
    if (!sceneId || !findCoreScene(a.doc.project, sceneId)) {
      const remediation = mkRemediation('no_active_scene');
      return {
        ok: false,
        errorResult: { success: false, action, message: `Cannot ${action.replace(/_/g, ' ')}: no active scene exists`, error: 'No active scene', remediation },
      };
    }
    return { ok: true, projectId: a.state.id, sceneId };
  },
  async resolve(raw, action) {
    const selectors = selectorList(raw);
    if (selectors.length === 0) return noSelectorsResult(action);
    const dbIds: string[] = [];
    const names: string[] = [];
    for (const selector of selectors) {
      const found = await findTrackBySelector(selector, action);
      if (!found.ok) return found;
      dbIds.push(found.trackId);
      names.push(found.trackName);
    }
    return { ok: true, dbIds, names };
  },
};

type Handler = (params: Record<string, unknown>) => Promise<OperationResult>;

export const CORE_ANIMATE_TOOL_HANDLERS: Readonly<Record<string, Handler>> = animateToolHandlers(CORE_ENV);
