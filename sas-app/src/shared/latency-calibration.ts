/** What the button and the command say before they make a sound (engine ADR 0010, "What the client does"). */
export const CALIBRATE_ABOUT =
  'Calibrate plays three short clicks on the speakers and listens for them. They are about as loud as a metronome, also when the master volume is down. Put the microphone near the speakers, or run a cable from the output to the input.';

/** Beside a saved offset that has the lateness of an older engine in it. It stays in use until a new one is set. */
export const LATENCY_MEASURE_AGAIN =
  'This value was measured with an older version of Studio, which placed recordings later on this computer than this version does. Press Calibrate to measure it again. Until then the old value stays in use.';

/** Beside a saved offset that was measured with another input or output than the ones in use. */
export const LATENCY_OTHER_DEVICES =
  'This value was measured with another input or output. Press Calibrate to measure it again. Until then the old value stays in use.';

/** Why a saved offset should be measured again. */
export type StaleLatency = 'oldEngine' | 'otherDevices';
