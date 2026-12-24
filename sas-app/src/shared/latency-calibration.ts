/**
 * Why the recording delay can't be measured: the measurement would need a sound that the engine plays while it
 * listens, counted by the clock of the capture. Said by the audio settings, by the page's own call and by the tool.
 */
export const LATENCY_CALIBRATION_OFF =
  'Calibrate is not available yet: Studio can’t play a test sound while it listens, so it can’t measure the delay. The saved value stays in use.';
