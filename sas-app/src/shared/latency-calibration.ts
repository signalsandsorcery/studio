/**
 * Why the recording delay can't be measured: the measurement would need a sound that the engine plays while it
 * listens, counted by the clock of the capture. Said by the audio settings, by the page's own call and by the tool.
 */
export const LATENCY_CALIBRATION_OFF =
  'Calibrate is not available yet: Studio can’t play a test sound while it listens, so it can’t measure the delay. The saved value stays in use.';

/** Beside a saved offset that has the lateness of an older engine in it. It stays in use until a new one is set. */
export const LATENCY_MEASURE_AGAIN =
  'This value was measured with an older version of Studio, which placed recordings later on this computer than this version does. Measure it again, and set the new value with: sas run input_set_latency -p samples=<number>. Until then the old value stays in use.';
