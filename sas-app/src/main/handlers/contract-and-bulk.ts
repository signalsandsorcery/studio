import { ipcMain } from 'electron';
import { gatherSiblingScenes } from '../services/sibling-scene-context';
// Used by the bulk-add handler's catch block (its try block re-imports lazily).
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { refusalOf } from '../services/ai-refusal';
import { userIntentHandler } from '../services/user-intent';
import type { SiblingSceneContext } from '../../music-engine/services/contract-description-extractor';

/**
 * AI-powered generation IPC handlers:
 * - `contract-prompt:generate` — extract BPM/key/style + chords from a natural
 *   language prompt, biased by sibling scenes' musical context.
 * - `bulk-add:generate` — generate a full arrangement (multiple tracks) in one
 *   operation, streaming progress events to the renderer.
 *
 * Extracted verbatim from setup-handlers.ts (god-file split W8). Relative import
 * paths bumped one level for the new handlers/ depth.
 */
/** S-573: on a core project, the scene's meter and the sibling scenes from the document; null on a legacy-engine project. */
async function coreContractContext(sceneId: string | undefined): Promise<{ siblings: SiblingSceneContext[]; timeSignature: string | null } | null> {
  const { isCoreProjectOpen } = await import('../services/core-project-state');
  if (!isCoreProjectOpen()) return null;
  const [{ activeCoreDocument }, { findCoreScene }, { coreSiblingScenes }] = await Promise.all([
    import('../services/core-document-runtime'),
    import('../services/core-document'),
    import('../tools/core/core-ui-parity-handlers'),
  ]);
  const doc = activeCoreDocument()?.doc;
  if (!doc) return { siblings: [], timeSignature: null };
  const scene = sceneId ? findCoreScene(doc.project, sceneId)?.scene : undefined;
  return { siblings: await coreSiblingScenes(doc, sceneId ?? ''), timeSignature: scene ? `${scene.meter.num}/${scene.meter.den}` : null };
}

export function registerContractAndBulkHandlers(): void {
  // ============================================================================
  // Contract Prompt Handlers (AI-powered musical parameter extraction)
  // ============================================================================

  /**
   * Generate contract parameters from a natural language prompt.
   * Uses lightweight LLM to extract BPM, key, and style, then generates chords.
   */
  ipcMain.handle('contract-prompt:generate', async (
    _event,
    params: {
      prompt: string;
      bars?: number;
      sceneId?: string;
      barsAuthority?: 'prompt' | 'caller';
      /** Meter twin of barsAuthority (Migration 078): 'caller' for stored-prompt regen. */
      meterAuthority?: 'prompt' | 'caller';
      /**
       * Explicit caller meter (Migration 078). When present and parse-legal it
       * wins over the scene-row lookup — the Meter-selector regen passes the
       * just-picked value so the grid is pinned to it even if a stale read
       * were possible. Omitted = the scene's stored time_signature.
       */
      timeSignature?: string;
    }
  ) => {
    const bars = params.bars ?? 4;
    const barsAuthority = params.barsAuthority ?? 'prompt';
    const meterAuthority = params.meterAuthority ?? 'prompt';
    console.log(
      `[IPC] contract-prompt:generate prompt="${params.prompt}" bars=${bars} barsAuthority=${barsAuthority} meterAuthority=${meterAuthority} timeSignature=${params.timeSignature ?? 'scene'} sceneId=${params.sceneId ?? 'none'}`
    );
    try {
      // Gather sibling scenes' musical context (key + chords) so the LLM can
      // choose a key + progression that fits the rest of the project. Excludes
      // the current scene (`params.sceneId`) so a regenerate doesn't see its
      // own previous key. Shared with compose_scene and compose_contract.
      // S-573: on a project of the new engine the scene's meter and its siblings come from the project DOCUMENT
      // (the music DB holds no rows for it: the meter read fell back to 4/4 and the siblings were the legacy
      // binding's), the same reads as scene_generate_contract (core-ui-parity-handlers.ts).
      const core = await coreContractContext(params.sceneId);
      const siblingScenes = core ? core.siblings : await gatherSiblingScenes(params.sceneId);

      // The caller's explicit meter or, when omitted, the scene's stored meter
      // (Migration 078). It parameterizes the grammar teaching and sizes the
      // returned grid; the RENDERER owns applying any prompt-won
      // effectiveTimeSignature (mirroring how it applies bars).
      const { tryParseTimeSignature } = await import('../../shared/utils/time-signature');
      let sceneTimeSignature = '4/4';
      if (params.timeSignature && tryParseTimeSignature(params.timeSignature)) {
        sceneTimeSignature = params.timeSignature;
      } else if (core) {
        if (core.timeSignature) sceneTimeSignature = core.timeSignature;
      } else if (params.sceneId) {
        try {
          const { getSceneTimeSignature } = await import('../services/scene-service');
          const tsResult = getSceneTimeSignature(params.sceneId);
          if (tsResult.success && tsResult.timeSignature) {
            sceneTimeSignature = tsResult.timeSignature;
          }
        } catch (err) {
          console.warn('[IPC] contract-prompt:generate: scene meter lookup failed, using 4/4:', err);
        }
      }

      const { generateContractFromPrompt } = await import('../../music-engine/services/contract-prompt-service');
      const result = await generateContractFromPrompt(
        params.prompt,
        bars,
        siblingScenes.length > 0 ? siblingScenes : undefined,
        { barsAuthority, meterAuthority, timeSignature: sceneTimeSignature }
      );
      console.log(
        `[IPC] contract-prompt:generate result: ${result.success ? 'success' : 'failed'} (siblingCount=${siblingScenes.length})`
      );
      return result;
    } catch (error) {
      console.error('[IPC] Failed to generate contract from prompt:', error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
        refused: refusalOf(error) ?? undefined,
      };
    }
  });

  console.log('[Setup] ✓ contract prompt handler registered');

  // ============================================================================
  // Bulk Add Handler (generate full arrangement in one operation)
  // ============================================================================


  console.log('[Setup] ✓ bulk-add handler registered');
}
