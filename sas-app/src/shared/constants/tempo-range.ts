/**
 * The project tempo range, in BPM: the one owner on the app side. It mirrors the engine core's
 * (`crates/model` `TEMPO_MIN`/`TEMPO_MAX`), which refuses a tempo outside it as `TEMPO_OUT_OF_RANGE`.
 * Every check of a project's tempo, Desktop and Web, reads these; the legacy engine's 20-960 is not a project range.
 */
export const TEMPO_MIN_BPM = 20;
export const TEMPO_MAX_BPM = 300;

/** The core's error code for a tempo outside the range. */
export const TEMPO_OUT_OF_RANGE = 'TEMPO_OUT_OF_RANGE';

/** Whether `bpm` is a finite number inside [TEMPO_MIN_BPM, TEMPO_MAX_BPM]. */
export function isTempoInRange(bpm: unknown): bpm is number {
  return typeof bpm === 'number' && Number.isFinite(bpm) && bpm >= TEMPO_MIN_BPM && bpm <= TEMPO_MAX_BPM;
}

/** The one message for a refused tempo. */
export function tempoRangeMessage(got: unknown): string {
  return `Tempo must be between ${TEMPO_MIN_BPM} and ${TEMPO_MAX_BPM} BPM (got ${String(got)})`;
}

/** A refused tempo's `errorDetails`, shaped as the core's `TEMPO_OUT_OF_RANGE` details. */
export function tempoRangeDetails(got: unknown): Record<string, unknown> {
  return { code: TEMPO_OUT_OF_RANGE, pointer: '/bpm', min: TEMPO_MIN_BPM, max: TEMPO_MAX_BPM, bpm: got };
}
