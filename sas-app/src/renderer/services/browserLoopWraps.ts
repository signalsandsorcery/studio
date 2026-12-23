/** When the loop began again, on the audio context's clock. A recording is cut there, so the time must be exact. */

/** A stretch of steady tempo: `beat` is heard at `at` seconds. It holds from `from` until `to`. */
export interface TempoStretch { at: number; beat: number; bpm: number; from: number; to: number }

export interface LoopWrap {
  /** How many times the loop has been round. */
  loop: number;
  /** Context time, in seconds. */
  at: number;
}

/** When the pass that sounds at `now` began, or when the first one will. */
export function passStart(stretches: readonly TempoStretch[], loopBeats: number, now: number): number | null {
  const held = [...stretches].reverse().find(({ from }) => from <= now) ?? stretches[0];
  const perSecond = (held?.bpm ?? 0) / 60;
  if (!(perSecond > 0) || !(loopBeats > 0)) return null;
  const pass = Math.max(0, Math.floor((held.beat + (now - held.at) * perSecond) / loopBeats));
  return held.at + (pass * loopBeats - held.beat) / perSecond;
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
