/** When the loop began again, on the audio context's clock. A recording is cut there, so the time must be exact. */

/** A stretch of steady tempo: `beat` is heard at `at` seconds. It holds from `from` until `to`. */
export interface TempoStretch { at: number; beat: number; bpm: number; from: number; to: number }

export interface LoopWrap {
  /** How many times the loop has been round. */
  loop: number;
  /** Context time, in seconds. */
  at: number;
}

/** Every wrap after `since`, up to and with `now`. The times come from the tempo, never from when this is asked. */
export function wrapsBetween(stretches: readonly TempoStretch[], loopBeats: number, since: number, now: number): LoopWrap[] {
  const wraps: LoopWrap[] = [];
  if (!(loopBeats > 0)) return wraps;
  for (const { at, beat, bpm, from, to } of stretches) {
    const perSecond = bpm / 60;
    const start = Math.max(since, from);
    const end = Math.min(now, to);
    if (!(perSecond > 0) || !(end > start)) continue;
    const beatAt = (time: number): number => beat + (time - at) * perSecond;
    for (let loop = Math.max(1, Math.floor(beatAt(start) / loopBeats)); ; loop++) {
      const time = at + (loop * loopBeats - beat) / perSecond;
      if (time > end) break;
      if (time > start && loop > (wraps.at(-1)?.loop ?? 0)) wraps.push({ loop, at: time });
    }
  }
  return wraps;
}
