/**
 * S-238 item 4(i) (10-04): can anything sound right now?
 *
 * Every panel polls its track meters (`host.getTrackLevels` → `audio.getAllMeterLevels`) at ~30 Hz.
 * On 10-04 ~85% of the slow meter reads came at project load, before the first Play — reads of
 * silence, queued behind a stalled engine. When nothing can sound, the host now answers [] without
 * an engine call.
 *
 * Fed from the ONE path every engine call takes (`EngineClientCore.sendRequest`), so no caller can
 * forget it: a call that can start sound marks its source live when it is SENT; the matching stop
 * ends it only when the engine ANSWERS it, followed by a short tail (a quantized stop sounds on to the
 * boundary; reverb rings out). Wrong in the safe direction only — a failed or unknown stop leaves the
 * source live, and the meters poll as they always did. Process-wide: it survives an engine reconnect
 * (the engine process may still be playing).
 *
 * The safety net for any source not listed here: while "nothing can sound", the host still reads
 * the real levels once a second (one read for every panel); a level above the floor counts as sound.
 */

/** After the last source stops: the meters keep reading this long. */
export const SOUND_TAIL_MS = 5_000;
/** While nothing can sound: one real level read this often (shared by every panel). */
export const QUIET_PROBE_MS = 1_000;
/** A probe that saw a level keeps the meters reading this long (re-armed by every such read). */
export const OBSERVED_HOLD_MS = 5_000;
/** Below this (dBFS) a meter bar shows nothing — not "sound". The engine's floor is -120. */
export const AUDIBLE_FLOOR_DB = -80;
/** `audio.testTone` has no stop of its own (it makes a track and plays it): treat it as live this long. */
const TEST_TONE_HOLD_MS = 30_000;

const live = new Set<string>();
let quietAfterMs = 0;
let lastQuietProbeMs = Number.NEGATIVE_INFINITY;

const str = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '?');

function endWhere(match: (key: string) => boolean, now: number): void {
  let ended = false;
  for (const key of Array.from(live)) {
    if (match(key)) {
      live.delete(key);
      ended = true;
    }
  }
  if (ended) quietAfterMs = Math.max(quietAfterMs, now + SOUND_TAIL_MS);
}

/** The source a sound-STARTING call opens, or null. */
function startedSource(method: string, params: Record<string, unknown>): string | null {
  switch (method) {
    case 'deck.play':
      return `deck:${str(params.deckId)}`;
    case 'performanceDeck.play':
      return 'loop-b-player';
    case 'clipLauncher.launchScene':
      return `clips:${str(params.deckId)}`;
    case 'transport.play':
      return 'transport';
    case 'arrangement.play':
      return 'arrangement';
    case 'preview.play':
      return 'preview';
    case 'audio.startInputMonitoring':
      return 'input-monitoring';
    case 'audio.startRecording':
      return 'recording';
    // An open instrument window can play notes from its own on-screen keyboard.
    case 'plugin.showEditor':
      return `editor:${str(params.trackId)}:${str(params.pluginIndex)}`;
    default:
      return null;
  }
}

/** A call is about to go to the engine (before the reply). */
export function noteSoundCallSent(method: string, params: Record<string, unknown>, now: number = Date.now()): void {
  // The probe plays a click of its own.
  if (method === 'audio.testTone' || method === 'audio.probeInputOnset') {
    quietAfterMs = Math.max(quietAfterMs, now + TEST_TONE_HOLD_MS);
    return;
  }
  // A drawn note ends by itself, with no call that says so.
  if (method === 'track.auditionNote') {
    quietAfterMs = Math.max(quietAfterMs, now + SOUND_TAIL_MS);
    return;
  }
  const source = startedSource(method, params);
  if (source) live.add(source);
}

/** The engine answered a call (`ok` false: an error reply — a stop that failed ends nothing). */
export function noteSoundCallAnswered(method: string, params: Record<string, unknown>, ok: boolean, now: number = Date.now()): void {
  if (!ok) return;
  switch (method) {
    case 'deck.stop':
      endWhere((k) => k === `deck:${str(params.deckId)}`, now);
      return;
    case 'deck.stopAll':
      endWhere((k) => k.startsWith('deck:'), now);
      return;
    case 'performanceDeck.stop':
    case 'performanceDeck.stopAndReset':
      endWhere((k) => k === 'loop-b-player', now);
      return;
    case 'clipLauncher.stopDeck':
      endWhere((k) => k === `clips:${str(params.deckId)}`, now);
      return;
    case 'clipLauncher.stopAll':
      endWhere((k) => k.startsWith('clips:'), now);
      return;
    case 'transport.stop':
      endWhere((k) => k === 'transport', now);
      return;
    case 'arrangement.stop':
    case 'arrangement.clear':
      endWhere((k) => k === 'arrangement', now);
      return;
    case 'preview.stop':
    case 'preview.stopAndReset':
      endWhere((k) => k === 'preview', now);
      return;
    case 'audio.stopInputMonitoring':
      endWhere((k) => k === 'input-monitoring', now);
      return;
    case 'audio.stopRecording':
      endWhere((k) => k === 'recording', now);
      return;
    case 'plugin.hideEditor':
      endWhere((k) => k === `editor:${str(params.trackId)}:${str(params.pluginIndex)}`, now);
      return;
    case 'plugin.closeAllEditors':
      endWhere((k) => k.startsWith('editor:'), now);
      return;
    default:
      return;
  }
}

/**
 * S-468 H9: the engine answered the call "not served here" (METHOD_NOT_FOUND / NOT_AVAILABLE).
 * Permanent for the link, so it settles now instead of sticking:
 *  - a STOP that is not served can never be answered ok: it ends its source (then the tail), so
 *    `canAnythingSound()` does not stay true for the life of the process. The 1 Hz quiet probe
 *    still catches any real sound, so a wrong end costs at most a second of meters;
 *  - a START that is not served never started anything: the source it opened when sent is dropped.
 * A transient failure (busy, timeout) still ends nothing (noteSoundCallAnswered), the safe side.
 */
export function noteSoundCallUnserved(method: string, params: Record<string, unknown>, now: number = Date.now()): void {
  const source = startedSource(method, params);
  if (source) {
    live.delete(source);
    return;
  }
  noteSoundCallAnswered(method, params, true, now);
}

/** An engine push event (the user closed a plugin window with its own close button). */
export function noteSoundEngineEvent(eventName: string, params: Record<string, unknown>, now: number = Date.now()): void {
  // S-536: the engine core also says a window it was asked for could not open (`pluginEditorUnavailable`, after its
  // `pluginEditorClosed {reason: "unavailable"}`); the C++ engine never sends it.
  if (eventName === 'pluginEditorClosed' || eventName === 'pluginEditorUnavailable') {
    endWhere((k) => k === `editor:${str(params.trackId)}:${str(params.pluginIndex)}`, now);
  }
}

/** True unless nothing can sound: no live source, and past every tail / hold. */
export function canAnythingSound(now: number = Date.now()): boolean {
  return live.size > 0 || now < quietAfterMs;
}

/**
 * While nothing can sound: is a real level read due (the safety net)? True at most once per
 * {@link QUIET_PROBE_MS} across every caller — the caller that gets true does the read.
 */
export function takeQuietProbe(now: number = Date.now()): boolean {
  if (now - lastQuietProbeMs < QUIET_PROBE_MS) return false;
  lastQuietProbeMs = now;
  return true;
}

/** Feed a real level read back: anything above the floor counts as sound (re-arms the hold). */
export function noteObservedLevels(levels: ReadonlyArray<{ peakDb: number }>, now: number = Date.now()): void {
  if (levels.some((l: { peakDb: number }) => typeof l.peakDb === 'number' && l.peakDb > AUDIBLE_FLOOR_DB)) {
    quietAfterMs = Math.max(quietAfterMs, now + OBSERVED_HOLD_MS);
  }
}

/** For logs and tests: the sources currently live. */
export function liveSoundSources(): string[] {
  return Array.from(live).sort();
}

export function __resetSoundActivityForTesting(): void {
  live.clear();
  quietAfterMs = 0;
  lastQuietProbeMs = Number.NEGATIVE_INFINITY;
}
