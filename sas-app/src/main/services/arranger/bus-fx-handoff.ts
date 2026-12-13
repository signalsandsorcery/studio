/**
 * Bus FX handoff hooks (S-106, Steve: "if a setting is changed in a vst will
 * it be applied to both? It should be"). A panel bus's FX live twice — the
 * composition's instance and the arrangement's — with ONE truth, the panelBus
 * blob. Whichever Edit you are HEARING must have the latest settings, so the
 * places where the other Edit starts call in here:
 *
 *  - `beforeCompositionStart()` — the deck-start chokepoint
 *    (PlaybackRuleEngine.prepareForPlayback): the arrangement was last heard,
 *    so what changed on its instances is copied back first;
 *  - `routeEditorOpen()` / `noteCompositionEditorOpened()` — a panel's "edit
 *    FX" button: the window opens on the playing Edit's instance, and the
 *    open window is remembered so it can follow the next handoff.
 *
 * LEAF module (no engine / electron imports): the arrangement runtime
 * registers the implementation; with none registered every call is a no-op.
 * The composition start is never held up for long: the hook is bounded.
 */

export interface BusFxHandoffImpl {
  /** Arrangement → composition: copy the arrangement's changes back (and move open editor windows). */
  beforeCompositionStart(): Promise<void>;
  /** The playing Edit is the arrangement and has this bus: open ITS instance's editor (true = opened). */
  openOnArrangement(sceneId: string, pluginId: string, engineFxIndex: number): Promise<boolean>;
  /** A composition bus FX editor window was opened (to follow handoffs). */
  compositionEditorOpened(sceneId: string, pluginId: string, engineFxIndex: number): void;
}

/** The composition start waits at most this long for the reconcile. */
export const HANDOFF_BUDGET_MS = 1500;

let impl: BusFxHandoffImpl | null = null;

export function registerBusFxHandoff(next: BusFxHandoffImpl | null): void {
  impl = next;
}

/**
 * Wait for a handoff reconcile, at most `budgetMs` (it carries on in the background); never throws.
 * S-238: `busy()` true (a render holds the engine — its reads queue behind it) → don't wait at all;
 * the reconcile lands when the render ends (10-04: Play waited the whole 1.5 s, four times).
 */
export async function boundedHandoff(
  work: () => Promise<unknown>,
  label: string,
  budgetMs = HANDOFF_BUDGET_MS,
  busy?: () => boolean
): Promise<void> {
  if (busy?.()) {
    void work().catch((err: unknown) => console.warn(`[BusFxHandoff] ${label} reconcile failed:`, err));
    console.log(`[BusFxHandoff] ${label}: a render holds the engine — not waiting (the handoff lands after it)`);
    return;
  }
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      work(),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[BusFxHandoff] ${label}: reconcile still running after ${budgetMs} ms — not waiting longer`);
          resolve();
        }, budgetMs);
      }),
    ]);
  } catch (err: unknown) {
    console.warn(`[BusFxHandoff] ${label} reconcile failed:`, err);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Deck start: the arrangement's changes reach the composition first (bounded). */
export async function beforeCompositionStart(budgetMs = HANDOFF_BUDGET_MS): Promise<void> {
  const current = impl;
  if (!current) return;
  await boundedHandoff(() => current.beforeCompositionStart(), 'composition start', budgetMs);
}

/** A panel opens a bus FX editor: true when the arrangement's instance opened (the caller then opens nothing). */
export async function routeEditorOpen(sceneId: string, pluginId: string, engineFxIndex: number): Promise<boolean> {
  if (!impl) return false;
  try {
    return await impl.openOnArrangement(sceneId, pluginId, engineFxIndex);
  } catch (err: unknown) {
    console.warn('[BusFxHandoff] arrangement editor open failed (opening the composition one):', err);
    return false;
  }
}

export function noteCompositionEditorOpened(sceneId: string, pluginId: string, engineFxIndex: number): void {
  try {
    impl?.compositionEditorOpened(sceneId, pluginId, engineFxIndex);
  } catch (err: unknown) {
    console.warn('[BusFxHandoff] noting an open editor failed:', err);
  }
}
