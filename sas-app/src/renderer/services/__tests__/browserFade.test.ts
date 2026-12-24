/** Fades under a page clock that runs behind the sound, as Firefox's does by up to forty milliseconds. */
import { createCoreFader, rampGain, setCoreFader } from '../browserCoreFader';
import { clockLag, CUT_SECONDS, cutOut } from '../browserFade';

type Step = { kind: 'set' | 'ramp'; value: number; at: number };

/** What the sound's thread makes of the page's orders to a gain. */
class LateParam {
  steps: Step[] = [];
  value = 1;
  setValueAtTime(value: number, at: number): void { this.add({ kind: 'set', value, at }); }
  linearRampToValueAtTime(value: number, at: number): void { this.add({ kind: 'ramp', value, at }); }
  cancelScheduledValues(from: number): void { this.steps = this.steps.filter((step) => step.at < from); }
  /** As seen in Chrome now and then: what follows the hold begins at 0. */
  cancelAndHoldAtTime(from: number): void { this.steps = [{ kind: 'set', value: 0, at: from }]; }
  private add(step: Step): void { this.steps.push(step); this.steps.sort((a, b) => a.at - b.at); }
  heardAt(time: number): number {
    let [value, since] = [1, 0];
    for (const step of this.steps) {
      if (step.at > time) return step.kind === 'ramp' ? value + (step.value - value) * (time - since) / (step.at - since) : value;
      [value, since] = [step.value, step.at];
    }
    return value;
  }
}

const RATE = 48_000;
const LAG = 0.04;

/** A live context whose clock is `LAG` behind; the sound's own time runs in `sound`. */
function lateContext() {
  const sound = { now: 1 };
  const node = () => ({ gain: new LateParam(), connect: jest.fn(), disconnect: jest.fn() });
  const ctx = {
    baseLatency: 0, sampleRate: RATE,
    get currentTime() { return sound.now - LAG; },
    createGain: node, createChannelSplitter: node, createChannelMerger: node,
  };
  return { ctx: ctx as unknown as BaseAudioContext, sound };
}

beforeAll(() => { (globalThis as { AudioParam?: unknown }).AudioParam = class {}; });
afterAll(() => { delete (globalThis as { AudioParam?: unknown }).AudioParam; });

it('schedules ahead on a live clock only, and further where the clock is further behind', () => {
  const { ctx } = lateContext();
  expect(clockLag(ctx)).toBeGreaterThan(LAG);
  expect(clockLag({ currentTime: 0 } as BaseAudioContext)).toBe(0); // a file being written
  Object.assign((globalThis as unknown as { AudioParam: { prototype: object } }).AudioParam.prototype, { cancelAndHoldAtTime: () => {} });
  expect(clockLag(ctx)).toBe(0.01);
  delete (AudioParam.prototype as { cancelAndHoldAtTime?: unknown }).cancelAndHoldAtTime;
});

it('moves a fader without a step, however often it is moved', () => {
  const { ctx, sound } = lateContext();
  const param = new LateParam();
  let heard = param.heardAt(sound.now);
  let most = 0;
  const targets = [0.2, 0.9, 0.9, 0.1, 1.5, 0];
  // A move every 16 ms, as a dragged knob sends them; then a rest, and one more after it.
  for (let ms = 0; ms < 500; ms++) {
    if (ms % 16 === 0 && ms / 16 < targets.length) rampGain(ctx, param as unknown as AudioParam, targets[ms / 16]!);
    if (ms === 400) rampGain(ctx, param as unknown as AudioParam, 1);
    for (let i = 0; i < 48; i++) {
      sound.now += 1 / RATE;
      const next = param.heardAt(sound.now);
      most = Math.max(most, Math.abs(next - heard));
      heard = next;
    }
    if (ms === 399) expect(heard).toBe(0);
  }
  expect(heard).toBe(1);
  // The steepest straight ramp there is: 1.5 in 50 ms.
  expect(most).toBeLessThan(1.6 / (0.05 * RATE));
});

it('gives no order to a gain that is to stay as it is, and the last of two orders at one moment counts', () => {
  const { ctx, sound } = lateContext();
  const param = new LateParam();
  const ramp = (to: number): void => rampGain(ctx, param as unknown as AudioParam, to);
  ramp(1);
  expect(param.steps).toEqual([]);
  ramp(0.5);
  sound.now += 0.02;
  // On its way down, sent up and then down again before the sound has moved on.
  const before = param.heardAt(sound.now + 0.009);
  ramp(1);
  ramp(0.25);
  expect(param.heardAt(sound.now + 0.009)).toBeCloseTo(before);
  let most = 0;
  for (let at = sound.now; at < sound.now + 0.2; at += 1 / RATE) most = Math.max(most, Math.abs(param.heardAt(at + 1 / RATE) - param.heardAt(at)));
  expect(most).toBeLessThan(1 / (0.05 * RATE));
  expect(param.heardAt(sound.now + 0.2)).toBe(0.25);
  const steps = param.steps.length;
  ramp(0.25);
  expect(param.steps).toHaveLength(steps);
});

it('starts a move from the value a new fader was given, not from unity', () => {
  const { ctx, sound } = lateContext();
  const fader = createCoreFader(ctx);
  setCoreFader(ctx, fader, 0.25, 0, true, true);
  sound.now += 1;
  setCoreFader(ctx, fader, 0.5, 0, true);
  const left = fader.left.gain as unknown as LateParam;
  expect(left.heardAt(sound.now + 0.01)).toBe(0.25);
  expect(left.heardAt(sound.now + 0.2)).toBe(0.5);
});

it('cuts with a sound that needs no clock, and stays silent until it is stopped', () => {
  const samples = new Float32Array(2 * Math.ceil(CUT_SECONDS * RATE));
  const source = { connect: jest.fn(), start: jest.fn(), loop: false, loopStart: 0, loopEnd: 0, buffer: null as unknown };
  const buffer = { getChannelData: () => samples, duration: samples.length / RATE };
  const ctx = { sampleRate: RATE, createBuffer: jest.fn(() => buffer), createBufferSource: () => source };
  const gain = {};
  expect(cutOut(ctx as unknown as BaseAudioContext, { gain } as GainNode)).toBe(source);
  expect(source.connect).toHaveBeenCalledWith(gain);
  expect(source.start).toHaveBeenCalledWith(); // no time given: from the moment it arrives
  expect(source.loop).toBe(true);
  // With the gain's own 1: down in even steps to exactly 0, and the part that repeats is all silence.
  const half = samples.length / 2;
  expect(1 + samples[0]!).toBeCloseTo(1 - 1 / half);
  for (let i = 1; i < half; i++) expect(samples[i - 1]! - samples[i]!).toBeCloseTo(1 / half);
  expect([...samples.slice(half - 1)].every((x) => x === -1)).toBe(true);
  expect(source.loopStart * RATE).toBeCloseTo(half);
  expect(source.loopEnd).toBe(buffer.duration);
});
