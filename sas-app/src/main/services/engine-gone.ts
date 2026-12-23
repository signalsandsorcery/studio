/**
 * The audio engine's process is gone, by a crash or because it was stopped. It can say nothing any more, so the app says
 * for it that nothing plays and that a recording is over: else Play would stay lit (and the next press would only stop),
 * and the Recorder would record for ever, with the project not opened again and Quit refused.
 */
import { emitSyntheticEngineEvent } from '../../audio-engine/engine-client';
import { clearCorePluginHostView } from './core-plugin-host';
import { endTakeWithEngine } from './core-recording-store';
import { ENGINE_GONE } from './recording-cut-notice';

let ended = 0;
/** How many engines ended since the app started: work that spans two of them was cut off by the engine, not by the user. */
export const enginesEnded = (): number => ended;

/** Studio does not start the engine again by itself: it says so, with a button that does. */
export async function tellEngineGaveUp(): Promise<void> {
  const { showToast } = await import('../toast-helper');
  showToast({
    type: 'error',
    title: 'The audio engine keeps stopping',
    message: 'Studio has stopped starting it again. Nothing plays until it runs; what you changed is kept. If this song stops it every time, quit Studio, open it again and choose another song.',
    duration: 0,
    action: { label: 'Start it again', id: 'engine-restart' },
    key: 'engine-gave-up',
  });
}

export function tellEngineGone(): void {
  ended++;
  clearCorePluginHostView(); // the next engine counts its lost changes from none
  emitSyntheticEngineEvent({ eventName: 'allDecksStopped', params: {} });
  if (endTakeWithEngine()) emitSyntheticEngineEvent({ eventName: 'projectNotice', params: { kind: 'takeEndedEmpty', why: ENGINE_GONE } });
}
