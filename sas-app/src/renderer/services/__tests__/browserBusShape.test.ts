/** Ducking and Motion on a panel's bus: what they follow, what a song keeps, and the sound the worklet makes of them. */
import { readFileSync } from 'fs';
import { join } from 'path';
import { busShape, sceneKicks, type BusClock, type BusShape } from '../browserBusShape';
import { toPanelBus } from '../../../shared/sasplay/panel-bus';
import { lanePlaces, toVolumeLane, volumeLaneFrom } from '../../../shared/sasplay/volume-lane';
import { duckFrom, motionWith, NO_MOTION } from '../../../shared/sasplay/panel-shape';

const RATE = 48000;
const BLOCK = 128;
type Processor = { port: { onmessage: (event: { data: unknown }) => void }; process(input: Float32Array[][], output: Float32Array[][]): boolean };

/** The left and right gain at each frame for a steady 1 at the input, as the shipped worklet file makes them. */
function play(shape: BusShape, clock: (BusClock & { lag: number }) | null, seconds: number, input = (_frame: number): number => 1): [Float32Array, Float32Array] {
  let Made: (new () => Processor) | undefined;
  class Base { port = { onmessage: (): void => {}, postMessage: (): void => {} }; }
  const scope = globalThis as unknown as { currentFrame?: number };
  const code = readFileSync(join(__dirname, '../../../../public/bus-shape/worklet.js'), 'utf8');
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', code)(Base, (_: string, c: new () => Processor) => { Made = c; }, RATE);
  const node = new Made!();
  node.port.onmessage({ data: { shape, clock } });
  const total = Math.ceil((seconds * RATE) / BLOCK) * BLOCK;
  const out: [Float32Array, Float32Array] = [new Float32Array(total), new Float32Array(total)];
  for (let at = 0; at < total; at += BLOCK) {
    scope.currentFrame = at;
    const source = Float32Array.from({ length: BLOCK }, (_, i) => input(at + i));
    const made = [new Float32Array(BLOCK), new Float32Array(BLOCK)];
    node.process([[source, source]], [made]);
    out[0].set(made[0], at);
    out[1].set(made[1], at);
  }
  delete scope.currentFrame;
  return out;
}
const at = (seconds: number): number => Math.round(seconds * RATE);
const db = (gain: number): number => 20 * Math.log10(gain);
const clock = (over: Partial<BusClock & { lag: number }> = {}): BusClock & { lag: number } =>
  ({ parts: [{ frame: 0, qn: 0, bpm: 120 }], window: null, lag: 0, ...over });
const duck = (over: Partial<NonNullable<BusShape['duck']>> = {}): BusShape =>
  ({ duck: { amount: 1, presetId: 'classic', onsets: [1], velocities: [], lengthQn: 0, ...over }, motion: null, loopQn: 4 });
const motion = (over: Partial<NonNullable<BusShape['motion']>>): BusShape =>
  ({ duck: null, motion: { ...NO_MOTION, amount: 1, rateQn: 1, barQn: 4, ...over }, loopQn: 4 });

describe('the kicks a panel follows', () => {
  const kick = (startBeat: number, velocity = 1, pitch = 36): { startBeat: number; velocity: number; pitch: number } => ({ startBeat, velocity, pitch });

  it('takes kick tracks of the other panels, only the kicks of a whole kit, and repeats a short part', () => {
    const tracks = [
      { pluginId: 'drums', role: 'kicks', notes: [kick(0), kick(2, 0.5)], loopQn: 4 },
      { pluginId: 'drums', role: 'drums', notes: [kick(1), kick(1.5, 1, 42)], loopQn: 8 },
      { pluginId: 'drums', role: 'hats', notes: [kick(3)], loopQn: 8 },
      { pluginId: 'bass', role: '808s', notes: [kick(3.5)], loopQn: 8 },
    ];
    expect(sceneKicks(tracks, 'bass', 8)).toEqual({ onsetsQn: [0, 1, 2, 4, 6], onsetVels: [1, 1, 0.5, 1, 0.5], kickTrackCount: 2 });
  });

  it('makes a steady grid when no kicks are wanted, and a bar-long dip follow the meter', () => {
    const none = (): never => { throw new Error('not read'); };
    const bus = toPanelBus({ duck: { amount: 0.5, presetId: 'hard', source: 'eighths', length: 'bar' } });
    expect(busShape(bus, none, 3, 3)).toEqual({
      duck: { amount: 0.5, presetId: 'hard', lengthQn: 3, onsets: [0, 0.5, 1, 1.5, 2, 2.5], velocities: [] }, motion: null, loopQn: 3,
    });
    expect(busShape(toPanelBus({}), none, 4, 4)).toBeNull();
  });
});

describe('what a song keeps of them', () => {
  it('limits numbers, refuses unknown words, and drops a damaged value without the rest of the bus', () => {
    expect(duckFrom(7, 'hard')).toEqual({ amount: 1, presetId: 'hard', source: 'kicks', length: 'preset' });
    expect(duckFrom(1, 'loud')).toMatch(/Unknown sidechain preset 'loud'/);
    expect(duckFrom(Number.NaN, 'hard')).toMatch(/number/);
    expect(motionWith(NO_MOTION, { rateQn: 99, patternQn: [1, -1, 40] })).toEqual({ ...NO_MOTION, rateQn: 16, patternQn: [1, 16] });
    expect(motionWith(NO_MOTION, { shape: 'star' })).toMatch(/Unknown motion shape 'star'/);
    expect(motionWith(NO_MOTION, { patternQn: Array(17).fill(1) })).toMatch(/too long/);
    expect(toPanelBus({ volumeDb: -3, duck: { amount: 'x' }, motion: { shape: 'star' } })).toEqual({ volumeDb: -3, muted: false, soloed: false });
    const kept = { volumeDb: 0, muted: false, soloed: false, duck: duckFrom(0.4, 'subtle'), motion: { ...NO_MOTION, amount: 0.2 } };
    expect(toPanelBus(JSON.parse(JSON.stringify(kept)))).toEqual(kept);
  });
});

describe('ducking, as it sounds', () => {
  it('dips by the preset on the kick, is back a beat later, and dips again in the next pass', () => {
    const [left, right] = play(duck(), clock(), 3);
    expect(left).toEqual(right);
    // The kick is at 0.5 s; Classic is fully down 5 ms later and holds for a twentieth of a beat.
    expect(left[at(0.499)]).toBe(1);
    expect(db(left[at(0.52)])).toBeCloseTo(-7, 1);
    expect(left[at(1.1)]).toBeCloseTo(1, 3);
    expect(db(left[at(2.52)])).toBeCloseTo(-7, 1);
  });

  it('follows the amount, a soft kick, a set length and the waiting time of the effects before it', () => {
    expect(db(play(duck({ amount: 0.5 }), clock(), 1)[0][at(0.52)])).toBeCloseTo(-3.5, 1);
    // Classic lets half of the softness through: a kick of half strength dips three quarters as deep.
    expect(db(play(duck({ velocities: [0.5] }), clock(), 1)[0][at(0.52)])).toBeCloseTo(-5.25, 1);
    expect(db(play(duck({ lengthQn: 4 }), clock(), 1)[0][at(0.6)])).toBeCloseTo(-7, 1);
    const late = play(duck(), clock({ lag: 4800 }), 1)[0];
    expect(late[at(0.599)]).toBe(1);
    expect(db(late[at(0.62)])).toBeCloseTo(-7, 1);
  });

  it('follows a tempo change from its frame on, stays inside loop markers, and is quiet while nothing plays', () => {
    const parts = [{ frame: 0, qn: 0, bpm: 120 }, { frame: at(0.25), qn: 0.5, bpm: 60 }];
    const slower = play(duck(), clock({ parts }), 1)[0];
    expect(slower[at(0.52)]).toBe(1);
    expect(db(slower[at(0.77)])).toBeCloseTo(-7, 1);
    // Beats 2 to 4 only: the kick on beat 1 is never reached, the one on beat 3 comes every second.
    const marked = play(duck({ onsets: [1, 3] }), clock({ window: { startBeat: 2, beats: 2 } }), 2)[0];
    expect(db(marked[at(0.52)])).toBeCloseTo(-7, 1);
    expect(db(marked[at(1.52)])).toBeCloseTo(-7, 1);
    expect(marked[at(1.02)]).toBeGreaterThan(0.95);
    expect(Math.min(...play(duck(), null, 1)[0])).toBe(1);
  });
});

describe('Motion, as it sounds', () => {
  it('moves the level and the pan by its shape, open at the start of each cycle', () => {
    const [level] = play(motion({ target: 'amp', shape: 'square', amount: 0.8 }), clock(), 1);
    expect(level[at(0.1)]).toBeCloseTo(1, 4);
    expect(level[at(0.4)]).toBeCloseTo(0.2, 4);
    const [left, right] = play(motion({ target: 'pan', shape: 'square' }), clock(), 1);
    expect([left[at(0.1)], right[at(0.1)]].map((v) => Math.round(v * 100))).toEqual([0, 100]);
    expect([left[at(0.4)], right[at(0.4)]].map((v) => Math.round(v * 100))).toEqual([100, 0]);
  });

  it('gives a random cycle the same level in every pass, the one Desktop has', () => {
    const [level] = play(motion({ target: 'amp', shape: 'random' }), clock(), 4);
    // The first cycle's level is splitmix64's first output from 0.
    expect(level[at(0.25)]).toBeCloseTo(Number(0xe220a8397b1dcdafn >> 11n) / 2 ** 53, 5);
    expect(level[at(2.25)]).toBeCloseTo(level[at(0.25)], 5);
    expect(level[at(0.75)]).not.toBeCloseTo(level[at(0.25)], 2);
  });

  it('closes the filter over high notes and leaves low ones', () => {
    const tone = (freq: number) => (frame: number): number => Math.sin((2 * Math.PI * freq * frame) / RATE);
    const peak = (sound: Float32Array, from: number, to: number): number => Math.max(...sound.slice(at(from), at(to)).map(Math.abs));
    const wobble = motion({ shape: 'square', depthOct: 5, resonance01: 0 });
    const [high] = play(wobble, clock(), 1, tone(6000));
    expect(peak(high, 0.1, 0.2)).toBeGreaterThan(0.9);
    expect(peak(high, 0.35, 0.45)).toBeLessThan(0.05);
    expect(peak(play(wobble, clock(), 1, tone(60))[0], 0.35, 0.45)).toBeGreaterThan(0.9);
    const [swept] = play(motion({ mode: 'sweep' }), clock(), 2, tone(6000));
    expect(peak(swept, 0.05, 0.1)).toBeLessThan(0.05);
    expect(peak(swept, 1.9, 1.95)).toBeGreaterThan(0.8);
  });
});

describe("a track's volume curve", () => {
  const curve = (points: Array<{ time: number; db: number }>): BusShape => ({ duck: null, motion: null, loopQn: 4, lane: lanePlaces(points) });

  it('is refused whole for one bad point, is put in time order, and keeps inside the fader', () => {
    expect(volumeLaneFrom([{ time: 0, db: 0 }, { time: 'x', db: 0 }])).toMatch(/point 1 must be/);
    expect(volumeLaneFrom([{ time: 2, db: -200 }, { time: -1, db: 40 }])).toEqual([{ time: 0, db: 6 }, { time: 2, db: -80 }]);
    expect(toVolumeLane({ time: 0 })).toEqual([]);
  });

  it('is the level at each second of the loop, straight in fader travel between two points, in every pass', () => {
    const [level] = play(curve([{ time: 0, db: 0 }, { time: 1, db: -20 }, { time: 1.5, db: -20 }]), clock(), 4);
    expect(db(level[at(0.005)])).toBeCloseTo(0, 0);
    // Half way: the middle of the two fader places, not of the two levels.
    const middle = 20 * Math.log((Math.exp(-6 / 20) + Math.exp(-26 / 20)) / 2) + 6;
    expect(db(level[at(0.5)])).toBeCloseTo(middle, 1);
    expect(db(level[at(1.8)])).toBeCloseTo(-20, 1);
    expect(db(level[at(2.5)])).toBeCloseTo(middle, 1);
    expect(db(play(curve([{ time: 0, db: -12 }]), null, 0.1)[0][at(0.05)])).toBeCloseTo(-12, 1);
  });
});

describe('in a song, which never comes round', () => {
  it('Motion starts over at each anchor', () => {
    const motion = { ...NO_MOTION, amount: 1, target: 'amp', shape: 'square', rateQn: 4, barQn: 4, anchors: [0, 3] } as const;
    const [left] = play({ duck: null, motion: { ...motion, patternQn: [], anchors: [...motion.anchors] }, loopQn: 0 }, clock(), 3);
    // Two quarter notes open, then closed, until the section at the third opens it again. A quarter note is half a second.
    expect(left[at(0.9)]).toBeGreaterThan(0.99);
    expect(left[at(1.4)]).toBeLessThan(0.01);
    expect(left[at(2.4)]).toBeGreaterThan(0.99);
    expect(left[at(2.7)]).toBeLessThan(0.01);
  });
  // As the engine has it: a sweep's progress is its place in the loop, and a song has none. A change would alter songs already made.
  it('a sweep stands still at its start, though in a scene it travels', () => {
    const motion = { ...NO_MOTION, amount: 1, target: 'amp', mode: 'sweep', barQn: 4, patternQn: [] } as const;
    const song = play({ duck: null, motion: { ...motion, patternQn: [], anchors: [0] }, loopQn: 0 }, clock(), 2)[0];
    const scene = play({ duck: null, motion: { ...motion, patternQn: [] }, loopQn: 4 }, clock(), 2)[0];
    expect(song[at(1.8)]).toBeCloseTo(0, 5);
    expect(scene[at(1.8)]).toBeCloseTo(0.9, 1);
  });
  it('a kick late in the song does not duck its start', () => {
    const [left] = play({ ...duck({ onsets: [0.5, 3.9] }), loopQn: 0 }, clock(), 2.2);
    expect(left[at(0.2)]).toBeCloseTo(1, 5);
    expect(left[at(0.3)]).toBeLessThan(0.6);
    expect(left[at(2)]).toBeLessThan(0.6);
  });
  it("a track's curve is read at each pass's place in the scene, and holds after the last", () => {
    const lane = [{ time: 0, db: 0 }, { time: 1, db: 0 }, { time: 1, db: -40 }, { time: 2, db: -40 }];
    const passes = [{ at: 0, from: 2, length: 2 }, { at: 2, from: 0, length: 1 }];
    const [left] = play({ duck: null, motion: null, lane: lanePlaces(lane), loopQn: 4, passes }, clock(), 3);
    // Half a second is one quarter note: the second half of the scene first, then its first quarter.
    expect(db(left[at(0.5)])).toBeCloseTo(-40, 0);
    expect(db(left[at(1.4)])).toBeCloseTo(0, 0);
    expect(db(left[at(2.8)])).toBeCloseTo(0, 0);
  });
});
