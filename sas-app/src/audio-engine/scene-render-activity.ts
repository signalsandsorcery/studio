/**
 * S-333 (the app half of S-241): how many scene renders this process has in flight in the engine RIGHT NOW —
 * `scene.renderOnly` (layer cuts, freezes, passes, previews, exports) and `performanceDeck.loadScene` (a loop-b
 * load renders its scene). While one runs, the engine refuses every start with RENDER_IN_PROGRESS; a deck Play
 * checks this first, so it is refused BEFORE prepareForPlayback stops or mutes the other deck (many of these renders
 * hold no render lock: a scene WAV export, an audition preview, export_audio).
 */
let inFlight = 0;

/** Count one scene render from now until the returned `done()` (call it in a `finally`; extra calls are no-ops). */
export function noteSceneRenderStarted(): () => void {
  inFlight += 1;
  let ended = false;
  return (): void => {
    if (ended) return;
    ended = true;
    inFlight = Math.max(0, inFlight - 1);
  };
}

export function isSceneRenderInFlight(): boolean {
  return inFlight > 0;
}

export function sceneRendersInFlight(): number {
  return inFlight;
}

/** Tests only. */
export function resetSceneRenderActivityForTests(): void {
  inFlight = 0;
}
