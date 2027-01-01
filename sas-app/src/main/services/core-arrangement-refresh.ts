/**
 * The arranger on Desktop plays each layer from a rendered file. A layer whose notes, sound, effects or scene change
 * is rendered again here, while the song may go on playing: the old file is heard until the new one takes its place.
 *
 * Only the layers the engine calls missing or stale are rendered, one after the other, once the edits have paused for
 * {@link SETTLE_MS}; those of a Play that did not wait for the whole song follow it at once. They come in the order in
 * which they are heard, and while the song plays each section's are cued as soon as they are there. An edit made meanwhile drops that run: its files are not cued, and the edit's own run follows.
 * Leaving the arranger or closing the project drops it too. A cue never starts a stopped song. The app's render lock is
 * not taken: it stops playback, and a layer renders beside it. A layer that fails is tried again after the next change,
 * never in a loop.
 */
import { activeCoreDocument } from './core-document-runtime';
import { inOrderHeard } from './core-arrangement-ahead';
import { readArrangedSong } from './core-arrangement-doc';
import {
  coreArrangementPosition, coreArrangementTarget, cueCoreArrangement, layersNeedingStems, renderCoreStems, type CoreArrangementState, type CoreLayer,
} from './core-arrangement-transport';

/** How long the document rests before its layers render: a drag or a run of key presses is one render. */
export const SETTLE_MS = 300;

export interface RefreshHost {
  /** The project the page arranges now, or null. */
  arranging(): string | null;
  /** The layers have new files. */
  changed(projectId: string, state: CoreArrangementState): void;
  /** The song that plays has come to layers that are not there yet. */
  late(projectId: string, layers: readonly CoreLayer[]): void;
}

let timer: ReturnType<typeof setTimeout> | null = null;
let running: AbortController | null = null;
let again: RefreshHost | null = null;
/** The layers Play began without, by track, and not yet said to be late. */
let owed = new Set<string>();

/** Play began without these layers: they are rendered now, while the song goes on. */
export function renderTheRest(left: readonly CoreLayer[], host: RefreshHost): void {
  owed = new Set(left.map(({ trackId }) => trackId));
  start(host);
}

function start(host: RefreshHost): void {
  void refresh(host).catch((err: unknown) => {
    console.warn(`[CoreArrangementRefresh] the changed layers were not rendered: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/** The document of `projectId` changed: its stale layers render after a pause, when the page arranges that project. */
export function refreshArrangedLayers(projectId: string, host: RefreshHost): void {
  if (host.arranging() !== projectId) return;
  running?.abort();
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    start(host);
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
    const song = await readArrangedSong(cued.data);
    let section: number | null = null;
    /** The layers of a section are there, or the song is not cut in sections: what is heard next. */
    const next = async (left: readonly CoreLayer[], settled: () => Promise<void>): Promise<CoreLayer | null> => {
      const at = await coreArrangementPosition();
      if (!song || !at.ok) return left[0] ?? null;
      const ordered = inOrderHeard(left, song, at.data.positionSeconds);
      const { layer, due } = ordered[0]!;
      if (at.data.playing) {
        const place = Math.round(at.data.positionSeconds + due);
        if (section !== null && place !== section) {
          // The last layer of that section too, or it is not heard before the next section is there.
          await settled();
          if (!own.signal.aborted) await cueCoreArrangement(arrangementId);
        }
        section = place;
        const late = ordered.filter((one) => one.due <= 0 && owed.has(one.layer.trackId)).map((one) => one.layer);
        if (late.length > 0) host.late(projectId, late);
        for (const { trackId } of late) owed.delete(trackId);
      }
      return layer;
    };
    const out = await renderCoreStems(need, { projectId, signal: own.signal, next });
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
