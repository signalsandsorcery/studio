/**
 * S-333 (the app half of S-241): a sample preview the engine refused to start. While a scene render runs the engine
 * refuses every start (RENDER_IN_PROGRESS); while a plugin holds its message thread it refuses with ENGINE_BUSY_*.
 * Both are busy, not broken: the immediate start says so in a typed, retryable PluginError, and a bar-quantised
 * start (fired after its caller returned) logs it and shows a notice instead of dropping it silently.
 */
import type { BridgeResult } from '../../audio-engine/bridge-interface';
import { isEngineBusy, isRenderRefusal } from '../../audio-engine/engine-busy';
import { PluginError } from '../../shared/types/plugin-sdk.types';

export const PREVIEW_RENDER_REFUSED_MESSAGE = 'Audio is rendering right now — preview it again when the render finishes';

/** The immediate preview start's refusal: a render running → details `{ reason: 'RENDER_IN_PROGRESS', retryable }`. */
export function previewStartError(result: BridgeResult<unknown>): PluginError {
  if (isRenderRefusal(result)) {
    return new PluginError('ENGINE_ERROR', PREVIEW_RENDER_REFUSED_MESSAGE, { reason: 'RENDER_IN_PROGRESS', retryable: true });
  }
  if (isEngineBusy(result)) {
    return new PluginError('ENGINE_ERROR', result.error ?? 'A plugin is loading — preview again in a moment', {
      reason: result.errorCode ?? 'ENGINE_BUSY',
      retryable: true,
    });
  }
  return new PluginError('ENGINE_ERROR', result.error ?? 'Failed to start preview');
}

export type PreviewNotice = (title: string, message: string) => void;

const defaultNotice: PreviewNotice = (title: string, message: string): void => {
  void import('../toast-helper')
    .then(({ toast }) => toast.info(title, message, 4000))
    .catch(() => undefined);
};

/**
 * A deferred (bar-quantised) preview start came back refused or failed. Its caller already returned, so this is the
 * only place the user can hear of it: a render running → an info notice; a plugin loading → the engine client's own
 * "a plugin is loading" notice already shows (log only); anything else → logged.
 */
export function reportDeferredPreviewStart(result: BridgeResult<unknown>, notice: PreviewNotice = defaultNotice): void {
  if (result.ok) return;
  if (isRenderRefusal(result)) {
    console.log('[Preview] quantised start refused: a render is running');
    notice('One moment', PREVIEW_RENDER_REFUSED_MESSAGE);
    return;
  }
  if (isEngineBusy(result)) {
    console.log(`[Preview] quantised start refused while a plugin loads: ${result.error ?? result.errorCode}`);
    return;
  }
  console.warn(`[Preview] quantised start failed: ${result.error ?? 'unknown error'}`);
}
