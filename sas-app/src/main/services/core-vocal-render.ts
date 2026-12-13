/**
 * J9 (S-871; Steve, D-684: port everything left to the core): the text2voice panel's `renderVocalLine` on a project of the engine core.
 *
 * The legacy body (plugin-host-mixins/samples.ts) renders the line with the bundled audio tool (vocal-synth-service.ts,
 * no native engine) into `vocal_renders/` beside the project, which it finds by reading the `projects` row of the music DB.
 * On core the render is the SAME (the same service, the same voices and humanize), and only the folder differs:
 *   - the package belongs to the core (the app never writes into it), and no music-DB row is read (D-488, D-452), so the
 *     line goes to the machine-level folder the legacy body uses with no project bound, `<userData>/audio/vocal_renders`
 *     (its startup sweep of unplaced renders read the retired music DB and is gone);
 *   - like the legacy body it renders a FILE and touches no track (no ownership check, no write lane, no undo step);
 *     the panel places it with `writeAudioClip` (routed: the core imports it into the package as the track's clip).
 */

import * as path from 'path';

import { PluginError, type RenderVocalLineRequest, type RenderVocalLineResult } from '../../shared/types/plugin-sdk.types';
import type { CoreHostingHandler } from './core-plugin-hosting';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The render seam (tests replace the audio tool). */
export type CoreVocalRenderer = (request: RenderVocalLineRequest, outputDir: string, userDataDir: string) => Promise<RenderVocalLineResult>;

const defaultRenderer: CoreVocalRenderer = async (request, outputDir, userDataDir) => {
  const { renderVocalLine } = await import('./vocal-synth-service');
  return renderVocalLine(request, outputDir, userDataDir);
};
let renderer: CoreVocalRenderer = defaultRenderer;

/** Test seam: replace the renderer (null restores the audio tool's). */
export function _setCoreVocalRendererForTests(fn: CoreVocalRenderer | null): void {
  renderer = fn ?? defaultRenderer;
}

/** Where a core project's vocal renders go: the machine-level folder, never the package. */
export async function coreVocalRenderDir(): Promise<{ dir: string; userData: string }> {
  const { getConsistentUserDataPath } = await import('../../shared/paths');
  const userData = getConsistentUserDataPath();
  return { dir: path.join(userData, 'audio', 'vocal_renders'), userData };
}

const renderVocalLine: CoreHostingHandler = async (call, [request]): Promise<RenderVocalLineResult> => {
  if (!isRecord(request) || !Array.isArray(request.syllables)) {
    throw new PluginError('VALIDATION_ERROR', 'renderVocalLine: request.syllables must be an array', { reason: 'BAD_REQUEST' });
  }
  const req = request as unknown as RenderVocalLineRequest;
  try {
    const { dir, userData } = await coreVocalRenderDir();
    const result = await renderer(req, dir, userData);
    console.log(`[CoreVocal:${call.pluginId}] renderVocalLine →`, { syllables: req.syllables.length, voice: req.ttsVoice ?? '(default)', unvoiced: result.unvoicedIndices.length, filePath: result.filePath });
    return result;
  } catch (error: unknown) {
    if (error instanceof PluginError) throw error;
    const msg = error instanceof Error ? error.message : String(error);
    throw new PluginError('ENGINE_ERROR', `Failed to render vocal line: ${msg}`);
  }
};

/** Spread into CORE_HOST_HANDLERS. */
export const CORE_VOCAL_RENDER_HANDLERS: Readonly<Record<string, CoreHostingHandler>> = {
  renderVocalLine,
};
