/**
 * Tool-layer meter gate for PLUGIN-registered tools (SDK 2.50.0) — the agent
 * twin of `PluginHostImpl.assertSceneMeterSupported()`.
 *
 * Plugin skills materialize as `plugin:<pluginId>:<skillId>` tools via the
 * plugin-registry → ToolRegistry bridge. Their handlers ultimately hit the
 * host's content-write chokepoints, which throw `TIME_SIGNATURE_UNSUPPORTED`
 * — a raw PluginError, not the remediation envelope agents are taught to
 * read. This precheck refuses BEFORE the handler runs, with the standard
 * `mkRemediation('unsupported_value')` shape (see compose-contract-tool.ts).
 *
 * Fails OPEN on any lookup problem (no project, no active scene, DB
 * unavailable): with every scene 4/4 and every manifest undeclared this is
 * observably inert — the 2.50.0 dark-ship contract.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import {
  DEFAULT_TIME_SIGNATURE,
  manifestSupportsMeter,
} from '../../../shared/utils/time-signature';
import { mkRemediation, remediationToSuggestion } from '../../services/next-steps-engine';
import { isCoreProjectOpen } from '../../services/core-project-state';
import { activeCoreDocument } from '../../services/core-document-runtime';
import { findCoreScene } from '../../services/core-document';
import { coreSceneFor } from '../../services/core-musical-context';

/** Human-readable form of a manifest declaration for refusal copy. */
export function describeDeclaredMeters(declared: readonly string[] | '*' | undefined): string {
  if (declared === undefined) return DEFAULT_TIME_SIGNATURE;
  if (declared === '*') return 'all meters';
  return declared.join(', ');
}

/**
 * Check the OWNING plugin's meter declaration against the ACTIVE scene's
 * time signature. Returns `null` when the call may proceed (supported meter,
 * or nothing to judge), else a ready-to-return refusal `OperationResult`.
 *
 * The active-scene read is by `loop_sections.id` — the globally-unique DB
 * primary key (exempt from the project-scope rule); the id itself comes from
 * the CURRENT project's `active_scene_id`, so it is project-scoped upstream.
 */
export function checkPluginSceneMeter(
  pluginId: string,
  declared: readonly string[] | '*' | undefined,
  action: string,
  // S-639 B6: on a core project, the scene the core skill host captured (core-skill-host.ts); else loop-a's
  coreSceneId?: string | null,
): OperationResult | null {
  // S-639 B6: on a core project the scene and its meter are the document's, never the DB.
  if (isCoreProjectOpen()) {
    const doc = activeCoreDocument()?.doc;
    const sceneId = doc ? coreSceneId ?? coreSceneFor(doc, undefined)?.id ?? null : null;
    const scene = doc && sceneId ? findCoreScene(doc.project, sceneId)?.scene : undefined;
    if (!scene) return null; // no scene: the tool's own gates speak
    return meterRefusal(pluginId, declared, action, `${scene.meter.num}/${scene.meter.den}`);
  }
  // Off a core project the scene's meter was the retired music DB's (D-672), whose read threw: fail open.
  return null;
}

/** The refusal when the plugin's declaration does not cover `meter`, else null. */
function meterRefusal(
  pluginId: string,
  declared: readonly string[] | '*' | undefined,
  action: string,
  meter: string,
): OperationResult | null {
  if (manifestSupportsMeter(declared, meter)) return null;

  const declaredText = describeDeclaredMeters(declared);
  const reason =
    `Plugin '${pluginId}' supports ${declaredText} but the active scene is in ${meter}.`;
  const remediation = mkRemediation('unsupported_value', {
    reason,
    fix: 'Activate a 4/4 scene, or create one with scene_create timeSignature="4/4".',
  });
  return {
    success: false,
    action,
    message: `Scene time signature ${meter} is not supported by ${pluginId}`,
    error: reason,
    remediation,
    suggestion: remediationToSuggestion(remediation),
  };
}
