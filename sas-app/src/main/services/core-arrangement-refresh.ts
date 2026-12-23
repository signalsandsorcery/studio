/**
 * The arranger on Desktop plays each layer from a rendered file. A layer whose notes, sound, effects or scene change
 * is rendered again here, while the song may go on playing: the old file is heard until the new one takes its place.
 *
 * Only the layers the engine calls missing or stale are rendered, one after the other, once the edits have paused for
 * {@link SETTLE_MS}. An edit made meanwhile drops that run: its files are not cued, and the edit's own run follows.
 * Leaving the arranger or closing the project drops it too. A cue never starts a stopped song. The app's render lock is
 * not taken: it stops playback, and a layer renders beside it. A layer that fails is tried again after the next change,
 * never in a loop.
 */
import { activeCoreDocument } from './core-document-runtime';
import { coreArrangementTarget, cueCoreArrangement, layersNeedingStems, renderCoreStems, type CoreArrangementState } from './core-arrangement-transport';

/** How long the document rests before its layers render: a drag or a run of key presses is one render. */
export const SETTLE_MS = 300;

export interface RefreshHost {
  /** The project the page arranges now, or null. */
  arranging(): string | null;
  /** The layers have new files. */
  changed(projectId: string, state: CoreArrangementState): void;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running: AbortController | null = null;
let again: RefreshHost | null = null;

/** The document of `projectId` changed: its stale layers render after a pause, when the page arranges that project. */
export function refreshArrangedLayers(projectId: string, host: RefreshHost): void {
  if (host.arranging() !== projectId) return;
  running?.abort();
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void refresh(host).catch((err: unknown) => {
      console.warn(`[CoreArrangementRefresh] the changed layers were not rendered: ${err instanceof Error ? err.message : String(err)}`);
    });
  }, SETTLE_MS);
}

/** The page composes again, or another project is open: no further layer is rendered. */
export function stopRefreshingLayers(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  again = null;
  running?.abort();
}

async function renderLockFree(): Promise<void> {
  const { getTransitionRenderLock } = await import('./transition-render-lock');
  let lock: ReturnType<typeof getTransitionRenderLock>;
  try {
    lock = getTransitionRenderLock();
  } catch {
    return; // none is configured: a test, a start without a window
  }
  if (lock.getActiveKind() !== null) await lock.whenReleased();
}

async function refresh(host: RefreshHost): Promise<void> {
  if (running) {
    again = host;
    return;
  }
  const own = (running = new AbortController());
  try {
    const t = coreArrangementTarget();
    if (!t.ok || host.arranging() !== t.target.projectId) return;
    const { projectId, arrangementId } = t.target;
    // A start, an export or a freeze renders already, and may make these layers too.
    await renderLockFree();
    if (own.signal.aborted || host.arranging() !== projectId) return; // the page left the song, or closed it, while this waited
    const cued = await cueCoreArrangement(arrangementId);
    if (!cued.ok || own.signal.aborted) return;
    const need = layersNeedingStems(cued.data);
    if (need.length === 0) return;
    const out = await renderCoreStems(need, { projectId, signal: own.signal });
    for (const f of out.failed) console.warn(`[CoreArrangementRefresh] the layer of track ${f.trackId} was not rendered: ${f.error}`);
    if (own.signal.aborted || out.registered.length === 0 || activeCoreDocument()?.state.id !== projectId) return;
    const after = await cueCoreArrangement(arrangementId);
    if (after.ok) host.changed(projectId, after.data);
  } finally {
    running = null;
    const next = again;
    again = null;
    if (next) void refresh(next).catch(() => undefined);
  }
}
