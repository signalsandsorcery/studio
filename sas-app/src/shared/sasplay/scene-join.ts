/** The way from one scene to another that the song itself does not go: what a listener hears who jumps. */

type Stereo = [Int16Array, Int16Array];
type Sound = readonly [Int16Array, Int16Array];

const FADE_IN = 48;
/** The first scene gives way over 5 ms, and comes back as slowly. */
const YIELD = 240;

/** The loudest sample of a sound, as a number without its sign. */
export function peakOf(sound: Sound): number {
  let peak = 0;
  for (const side of sound) for (let i = 0; i < side.length; i += 1) peak = Math.max(peak, Math.abs(side[i]));
  return peak;
}

/**
 * The first scene (`tail`, its last frames) fades out over the join, and the start of the second (`head`) is as it is. Two loud
 * scenes would be louder together than either, up to a cut at full scale: there the first one gives way, on both sides alike,
 * so that nothing is louder than `ceiling`, the louder scene's own peak. It begins as loud as it was, and never jumps. Where
 * the two together stay below the ceiling, nothing is changed.
 */
export function joinOver(tail: Sound | null, head: Sound | null, frames: number, ceiling: number): Stereo {
  const out: Stereo = [new Int16Array(frames), new Int16Array(frames)];
  const leaving = (c: number, i: number): number => (tail ? tail[c][i] * (1 - (i + 1) / frames) : 0);
  const coming = (c: number, i: number): number => (head ? head[c][i] * Math.min(1, (i + 1) / FADE_IN) : 0);
  const gain = new Float64Array(frames).fill(1);
  for (let at = 0; tail && head && at < frames; at += 1) {
    let room = 1;
    for (const c of [0, 1]) {
      const [left, right] = [leaving(c, at), coming(c, at)];
      const sum = Math.round(left + right);
      if (Math.abs(sum) > ceiling) room = Math.min(room, Math.max(0, (Math.sign(sum) * ceiling - right) / left));
    }
    if (gain[at] <= room) continue;
    // Before the join the first scene is at its own level, so the way down begins there at the earliest.
    const down = Math.min(YIELD, at + 1);
    for (let i = at - down + 1; i < Math.min(frames, at + YIELD); i += 1) {
      const near = (1 + Math.cos((Math.PI * Math.abs(i - at)) / (i < at ? down : YIELD))) / 2;
      gain[i] = Math.min(gain[i], 1 - (1 - room) * near);
    }
  }
  out.forEach((side, c) => {
    for (let i = 0; i < frames; i += 1) side[i] = Math.max(-32768, Math.min(32767, Math.round(leaving(c, i) * gain[i] + coming(c, i))));
  });
  return out;
}
