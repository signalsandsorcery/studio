/**
 * A panel bus's Duck follows the scene's kicks on a project of the engine core. The core's Ducker slot holds the kick
 * times it was sent, so after any change that can move them (sidechain-refresh-service.ts: notes, tracks, roles, the
 * scene's meter or length, an undo or a redo, an open) the times are derived again and sent as a derived write
 * (`panelBus.setSidechain` with `derived` and `derivedBasis`): off the undo stack, so following the kicks after an
 * undo never clears the redo.
 *
 * Left as they are: a Duck the copy converter carried over (`literalOnsets`: the old project's times, played as they
 * were), and one whose source the document does not name (it may be a grid, not the kicks).
 */

import { activeCoreDocument, peekCoreDocumentStore } from './core-document-runtime';
import { coreScenes, findCoreScene, type CoreBus, type CoreScene } from './core-document';
import { coreStackSeq } from './core-animate';
import { coreBusDuckKnobs, coreBusDuckTimes, coreHostingKit as kit, type CoreHostingCall } from './core-plugin-hosting';

/** The scene's buses whose Duck follows the scene, each with the one panel its tracks belong to. */
function followingBuses(scene: CoreScene): Array<{ bus: CoreBus; pluginId: string; source: string; length: string }> {
  return scene.buses.flatMap((bus) => {
    if (!bus.chain.some((s) => s.type === 'ducker')) return [];
    const knobs = coreBusDuckKnobs(scene, bus.id);
    if (!knobs || knobs.literalOnsets || knobs.source === undefined) return [];
    const owners = new Set(scene.tracks.filter((t) => t.busId === bus.id).map(kit.ownerOf));
    const [pluginId] = [...owners];
    if (owners.size !== 1 || !pluginId) return [];
    return [{ bus, pluginId, source: knobs.source, length: knobs.length ?? 'preset' }];
  });
}

/** The panels and scenes of the open document with a Duck to refresh (sidechain-refresh-service.ts's list). */
export function coreBusDuckRefreshRows(): Array<{ pluginId: string; sceneId: string; sidechain: true }> {
  const doc = activeCoreDocument()?.doc;
  if (!doc) return [];
  return coreScenes(doc.project).flatMap(({ scene }) =>
    [...new Set(followingBuses(scene).map((b) => b.pluginId))].map((pluginId) => ({ pluginId, sceneId: scene.id, sidechain: true as const }))
  );
}

/**
 * The refresh of one panel's Duck in one scene (system-facing: any scene, active or not). The amount and the preset are
 * the Duck's own; only the times and the dip's length are derived. The document moved under the read (DERIVED_STALE):
 * read and derived once more; a second one is dropped, as the change that caused it has its own refresh.
 */
async function refreshPanelBusSidechain(call: CoreHostingCall, args: readonly unknown[]): Promise<void> {
  const sceneId = typeof args[0] === 'string' ? args[0] : '';
  for (let attempt = 0; attempt < 2; attempt++) {
    // The basis first: everything below is read from this document (or a later one, which the core then refuses).
    const basis = coreStackSeq();
    const scene = findCoreScene(kit.docOrThrow().project, sceneId)?.scene;
    // A core that names no basis takes no derived write, and an ordinary one would put a step on the user's stack.
    if (basis === null || !scene) return;
    let stale = false;
    for (const { bus, source, length } of followingBuses(scene).filter((b) => b.pluginId === call.pluginId)) {
      const held = await kit.facadeRead('panelBus.getSidechain', { panelBusId: bus.id });
      const now = held.ok ? (held.data as { present?: unknown; amount?: unknown; presetId?: unknown } | null) : null;
      if (now?.present !== true) continue;
      const times = await coreBusDuckTimes(scene, call.pluginId, source, length);
      // The notes could not be read: the Duck keeps the times it has.
      if (!times) continue;
      const r = await kit.hostingWrite(call, 'refreshPanelBusSidechain', args, () =>
        kit.facade(call, 'panelBus.setSidechain', { panelBusId: bus.id, amount: now.amount, presetId: now.presetId, ...times, derived: true, derivedBasis: basis }, false)
      );
      if (r.ok) continue;
      if (r.errorCode === 'DERIVED_STALE') {
        stale = true;
        break;
      }
      // The Duck was taken out since the read: nothing to follow with.
      if (r.errorCode === 'DERIVED_WOULD_CREATE') continue;
      console.warn(`[CoreHosting:${call.pluginId}] the Duck of bus ${bus.id} did not follow the kicks: ${r.error}`);
    }
    if (!stale) return;
    if (attempt === 0) await peekCoreDocumentStore()?.resync();
  }
}

export const CORE_BUS_DUCK_HANDLERS = { refreshPanelBusSidechain };
