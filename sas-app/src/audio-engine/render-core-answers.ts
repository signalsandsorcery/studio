/**
 * S-821 (the core's S-796 / S-799 answers, sas-engine-core `l2-package` aaa830a2): what the engine core's
 * `scene.renderOnly` reply now says, read once at the bridge so every render path (exports, bounces, previews,
 * freezes, layer stems, deck B) shows the same plain words.
 *
 *   - R5's `kind: "internal"` refusal (bounce.rs `disposition`, `Disposition::LiveOnly`): a live-only item reached a
 *     render's compile. It is the core's own error, never the project's: `success: false`,
 *     `errorCode: "RENDER_NOT_COMPILED"`, `notCompiled: [{kind: "internal", what, reason}]`. The core's long
 *     `errorMessage` (about external plugins and streamed files) would send the user hunting in a project that has
 *     nothing wrong, so the bridge replaces it with {@link RENDER_INTERNAL_MESSAGE} and marks the reply
 *     `internalError: true`. Retryable only when the core says so (it sends no flag on this refusal today).
 *     A mixed list (an internal item beside a project item: external, streamed, clipHeaderMismatch, ...) keeps the
 *     core's words, which are true for the project item, with {@link RENDER_INTERNAL_MESSAGE} appended (S-821 red
 *     team F1).
 *   - The other `notCompiled` kinds (`external`, `streamed`, `streamedClip`, `clipHeaderMismatch`, `unloadable`) keep
 *     the core's words, as before.
 *
 * The reply's `pluginNotices` (a built-in rendered as a pass-through, `builtinNotRendered`; a track whose audio clips
 * an instrument cannot hear, `clipsDropped`) are not refusals: each render path names them (core-playback-notices.ts
 * `renderPluginWarnings`). The legacy engine never sent any of this (D-418): its replies pass through unchanged.
 *
 * #579 (D-872): the core's full disk, `errorCode: "RENDER_DISK_SPACE"`: its free-space refusal before a byte is
 * written, and since core S-579 a write that hit a full disk, with `details {why: "noSpace", neededBytes?, freeBytes?}`
 * (the sizes from `details`; a pre-S-579 core sent only the words, "Not enough disk space to render: <need> bytes
 * needed, <free> free", read as a fallback). The raw byte counts named no remedy; the bridge words it with
 * `diskSpaceMessage` (sizes in MB/GB, what to do, the System requirements link). The code is kept, so callers and
 * tools still read it.
 */

import type { BridgeResult } from './bridge-interface';
import { coreDiskSpace, diskSpaceMessage } from '../shared/disk-space-message';

/** R5's refusal code (render.rs `NOT_COMPILED_CODE`). */
export const RENDER_NOT_COMPILED = 'RENDER_NOT_COMPILED' as const;

/** The `notCompiled` entry kind of a live-only item that reached a render (bounce.rs, the core's own error). */
export const NOT_COMPILED_INTERNAL_KIND = 'internal' as const;

/** The words every render path shows for R5's `internal` refusal. */
export const RENDER_INTERNAL_MESSAGE =
  'The render stopped on an internal problem in the new engine, not on anything in your project, so nothing was rendered. This is a fault in the engine, so please report it.';

/** The render-reply fields this concerns. */
export interface CoreRenderAnswerFields {
  success?: boolean;
  errorCode?: string;
  errorMessage?: string;
  /** R5: the items a `RENDER_NOT_COMPILED` refusal names. */
  notCompiled?: unknown;
  retryable?: boolean;
  /** Set by the bridge on R5's `internal` refusal (the core's own error). */
  internalError?: boolean;
  /** #579 (core S-579): `RENDER_DISK_SPACE`'s `{why: "noSpace", neededBytes?, freeBytes?}`. */
  details?: unknown;
}

/** The entries of a reply's `notCompiled` (absent or not a list: none). */
export function notCompiledEntries(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x)) : [];
}

/** R5's `internal` refusal: a `RENDER_NOT_COMPILED` reply that names a live-only item (the core's own error). */
export function isCoreInternalRenderRefusal(data: CoreRenderAnswerFields | null | undefined): boolean {
  if (!data || data.success !== false || data.errorCode !== RENDER_NOT_COMPILED) return false;
  return notCompiledEntries(data.notCompiled).some((e) => e.kind === NOT_COMPILED_INTERNAL_KIND);
}

/**
 * The bridge's pass over a render reply: R5's `internal` refusal gets {@link RENDER_INTERNAL_MESSAGE},
 * `internalError: true` and `retryable` only as the core sent it. Everything else passes through unchanged. The
 * core's own words go to the log. Never throws.
 */
export function annotateCoreRenderAnswers<T extends CoreRenderAnswerFields>(result: BridgeResult<T>, context: string): BridgeResult<T> {
  if (!result.ok || !result.data) return result;
  const data = result.data;
  const disk = data.success === false ? coreDiskSpace(data.errorCode, data.details, data.errorMessage) : null;
  if (disk) {
    const n = disk;
    console.warn(`[Render] ${context}: the core refused the render for disk space: ${String(data.errorMessage)}`);
    return { ...result, data: { ...data, errorMessage: diskSpaceMessage('render this audio', n?.need, n?.free) } };
  }
  if (!isCoreInternalRenderRefusal(data)) return result;
  const all = notCompiledEntries(data.notCompiled);
  const items = all.filter((e) => e.kind === NOT_COMPILED_INTERNAL_KIND);
  // F1: only an all-internal list is wholly the engine's; a project item beside it keeps the core's words
  const onlyInternal = items.length === all.length;
  const core = typeof data.errorMessage === 'string' ? data.errorMessage.trim() : '';
  const errorMessage = onlyInternal || core === '' ? RENDER_INTERNAL_MESSAGE : `${core}${/[.!?]$/.test(core) ? '' : '.'} ${RENDER_INTERNAL_MESSAGE}`;
  console.warn(
    `[Render] ${context}: the core refused the render on its own error (RENDER_NOT_COMPILED, kind internal): ` +
      `${items.map((e) => `${typeof e.what === 'string' ? e.what : '?'} (${typeof e.reason === 'string' ? e.reason : 'no reason'})`).join('; ')}`
  );
  return {
    ...result,
    data: { ...data, errorMessage, internalError: true, retryable: data.retryable === true },
  };
}
