/**
 * S-164 — what the user hears when the engine refuses to wake a dormant plugin while the main
 * transport plays (errorCode DEFERRED_UNTIL_STOP).
 *
 * Any dormant-plugin wake stops the whole transport for the instance creation (0.3–2 s of silence
 * on every track), so the engine never wakes during playback: an op that needs the instance (an
 * editor, parameters, programs, presets…) is refused with a typed code and the plugin stays
 * dormant. The app's answer is calm and honest, never a "Failed to…":
 *   - an EDITOR request: a toast naming the plugin ("Stop playback to open …"), and the track's
 *     chain is asked to wake (`track.materializeChain` queues until the stop) so the editor opens
 *     at once when the user asks again after stopping. It does NOT open by itself after the stop:
 *     a window appearing later, after the user moved on, would be a surprise (and the request may be
 *     stale by then) — the retry is one click on a plugin that is already loaded.
 *   - any other op: one generic toast (throttled); the caller's own result carries the refusal.
 */
import { DEFERRED_UNTIL_STOP, type MaterializeChainOutcome } from '../../audio-engine/bridge-interface';

/** Did the engine refuse because the main transport plays (S-164)? */
export function isDeferredUntilStop(result: { ok?: boolean; errorCode?: string } | null | undefined): boolean {
  return !!result && result.ok === false && result.errorCode === DEFERRED_UNTIL_STOP;
}

const THROTTLE_MS = 5000;
let lastToastAt = Number.NEGATIVE_INFINITY;
let now: () => number = Date.now;
type ToastFn = (t: { type: 'info'; title: string; message: string; duration: number }) => void;
let toastOverride: ToastFn | null = null;

async function toast(title: string, message: string): Promise<boolean> {
  if (now() - lastToastAt < THROTTLE_MS) return false;
  lastToastAt = now();
  const t = { type: 'info' as const, title, message, duration: 6000 };
  if (toastOverride) {
    toastOverride(t);
    return true;
  }
  try {
    const { showToast } = await import('../toast-helper');
    showToast(t);
  } catch {
    /* headless (tests, CLI) */
  }
  return true;
}

/** The editor refusal's words (also the agent tool's message). */
export function deferredEditorMessage(pluginName: string): string {
  return `"${pluginName}" is still unloaded (its track is frozen), and loading it during playback would interrupt the music. Stop playback, then open it again — it will be ready by then.`;
}

/**
 * An editor request was refused (DEFERRED_UNTIL_STOP): say so calmly, and ask the chain to wake on
 * stop so the next request opens at once. Never throws.
 */
export async function deferredEditorOpen(
  engine: { materializeChain?(trackId: string): Promise<MaterializeChainOutcome> },
  trackId: string,
  pluginName: string
): Promise<void> {
  await toast('Stop playback to open this plugin', deferredEditorMessage(pluginName));
  try {
    if (typeof engine.materializeChain === 'function') await engine.materializeChain(trackId);
  } catch {
    /* best-effort readiness */
  }
}

/**
 * The bridge saw DEFERRED_UNTIL_STOP for `method` (not an editor request — those are told by name
 * at their call site). One calm toast, throttled.
 */
export async function noteDeferredOnDemand(method: string): Promise<void> {
  if (method === 'plugin.showEditor') return;
  await toast(
    'A frozen plugin loads when playback stops',
    'That needs a plugin that is still unloaded (its track is frozen); loading it during playback would interrupt the music. Stop playback, then try again.'
  );
}

/** Tests: a fake clock / toast sink; null restores the defaults. */
export function setDeferredWakeNoticeForTests(next: { now?: () => number; toast?: ToastFn } | null): void {
  now = next?.now ?? Date.now;
  toastOverride = next?.toast ?? null;
  lastToastAt = Number.NEGATIVE_INFINITY;
}
