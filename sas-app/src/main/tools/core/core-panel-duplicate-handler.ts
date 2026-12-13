/**
 * D-499: `panel_duplicate_track` on a project of the engine core: the owning panel (`meta['app.owner']`) runs its
 * own `duplicateTrack` (core-plugin-hosting.ts: the core's track.copyToScene, placed and renamed as v1, a new Surge
 * preset, one undo step). No music DB (D-488). The legacy handler is panel-duplicate-tool.ts.
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { PluginTrackHandle } from '../../../shared/types/plugin-sdk.types';
import { findTrackBySelector } from '../lib/prerequisites';
import { PANEL_DUPLICATE_ACTION, panelDuplicateRefusal, panelDuplicateReply } from '../panel-duplicate-tool';
import { findCoreTrack } from '../../services/core-document';
import { coreDocOr, coreOwnedTrack, hostErrorText, invokeOwnerHost } from './core-panel-route';

const panelDuplicateTrack = async (params: Record<string, unknown>): Promise<OperationResult> => {
  const action = PANEL_DUPLICATE_ACTION;
  const d = coreDocOr(action);
  if (!d.ok) return d.fail;
  const t = await findTrackBySelector(String(params.track ?? ''), action);
  if (!t.ok) return t.errorResult;
  const owned = coreOwnedTrack(action, t.trackId);
  if (!owned.ok) return owned.fail;
  try {
    const copy = await invokeOwnerHost<PluginTrackHandle>(owned.owner, 'duplicateTrack', [t.trackId]);
    const sceneId = findCoreTrack(d.doc.project, t.trackId)?.scene.id ?? '';
    return panelDuplicateReply(t.trackId, t.trackName, owned.owner, sceneId, copy);
  } catch (err: unknown) {
    return panelDuplicateRefusal(`The panel did not copy "${t.trackName}": ${hostErrorText(err)}`, 'copy_failed', 'Fix what the panel names, then retry.');
  }
};

export const CORE_PANEL_DUPLICATE_HANDLERS: Readonly<Record<string, (params: Record<string, unknown>) => Promise<OperationResult>>> = {
  panel_duplicate_track: panelDuplicateTrack,
};
