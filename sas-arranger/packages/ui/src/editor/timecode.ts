/**
 * Time on the timeline (S-169, D-073): subtle clock readouts beside the bars —
 * a section's start–end ("0:00–0:30") and the time under the cursor or at the
 * playhead ("17.3 · 0:42.6"). One project tempo; each section's beats already
 * come from its own meter (quarter notes per bar), so meter changes are exact.
 */
import type { TimelineInstance, TimelineModel } from './model';

/** Seconds at a timeline beat (quarter notes) at `bpm`. */
export function secondsAtBeat(beat: number, bpm: number): number {
  return bpm > 0 ? (beat * 60) / bpm : 0;
}

/**
 * A clock for people: "m:ss" (h:mm:ss past an hour), rounded to the second —
 * or with `tenths`, "m:ss.s" rounded to the tenth; `floor` truncates instead.
 * Rounding is on the whole value, so 59.96 s reads "1:00", never "0:60".
 */
export function formatClock(seconds: number, opts: { tenths?: boolean; floor?: boolean } = {}): string {
  const unit = opts.tenths ? 10 : 1;
  const total = Math.max(0, (opts.floor ? Math.floor : Math.round)(seconds * unit + (opts.floor ? 1e-9 : 0)));
  const whole = Math.floor(total / unit);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const ss = String(s).padStart(2, '0');
  const frac = opts.tenths ? `.${total % unit}` : '';
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}${frac}` : `${m}:${ss}${frac}`;
}

/** A section's span as a clock range: "0:00–0:30", both ends floored to the second (so one ends where the next begins). */
export function sectionTimeRange(inst: Pick<TimelineInstance, 'startBeat' | 'lengthBeats'>, bpm: number): string {
  const at = (beat: number): string => formatClock(secondsAtBeat(beat, bpm), { floor: true });
  return `${at(inst.startBeat)}–${at(inst.startBeat + inst.lengthBeats)}`;
}

/**
 * The bar and beat at a timeline beat, in that section's meter: "17.3" (bar
 * 17, its 3rd beat — eighths in 6/8). Null past the end.
 */
export function barBeatAt(model: Pick<TimelineModel, 'instances'>, beat: number): string | null {
  const inst = model.instances.find((i) => beat >= i.startBeat && beat < i.startBeat + i.lengthBeats);
  if (!inst) return null;
  const local = beat - inst.startBeat;
  const bar = Math.floor(local / inst.qpb + 1e-9);
  const [, den] = inst.meter.split('/').map(Number);
  const beatQn = den > 0 ? 4 / den : 1;
  const within = Math.floor((local - bar * inst.qpb) / beatQn + 1e-9) + 1;
  return `${inst.startBar + bar}.${within}`;
}

/** The ruler readout: "17.3 · 0:42.6" (bar.beat · m:ss.s), or just the clock past the end. */
export function timeReadout(model: Pick<TimelineModel, 'instances'>, beat: number, bpm: number): string {
  const clock = formatClock(secondsAtBeat(beat, bpm), { tenths: true });
  const at = barBeatAt(model, beat);
  return at ? `${at} · ${clock}` : clock;
}
