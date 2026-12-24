/**
 * Ducking and Motion on one panel's bus, or the volume curve of one track. The page sends what they follow (the kicks, the tempo and where the loop is on
 * this context's clock); every gain and cutoff is worked out here, sample by sample, as the audio is made. The curves
 * are the Core's (sas-engine-core crates/graph, ducker.rs and motion.rs).
 */
const PRESETS = {
  subtle: { depthDb: 3, attackMs: 6, holdQn: 0, releaseQn: 0.5, curve: 4, velocity: 0.5 },
  classic: { depthDb: 7, attackMs: 5, holdQn: 0.05, releaseQn: 0.9, curve: 5, velocity: 0.5 },
  hard: { depthDb: 12, attackMs: 4, holdQn: 0.1, releaseQn: 1.1, curve: 6, velocity: 0.4 },
};
/** At or below this an amount is off. */
const OFF = 0.001;
const MIN_QN = 0.001;
const clamp = (low, high, value) => Math.min(high, Math.max(low, value));
const wrap = (value, length) => (length > 0 ? ((value % length) + length) % length : value);

const same = (place) => place;
const timeOf = (point) => point.time;
const startOf = (pass) => pass.at;

/** How many of the sorted `places` are at or before `qn`. A song has thousands of them, so not one by one. */
function passed(places, qn, at = same) {
  let low = 0;
  let high = places.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (at(places[middle]) <= qn) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Where in its scene a track is, `qn` into the song. After a pass it stays at the pass's end, for what still rings out. */
function inScene(passes, qn) {
  const { at, from, length } = passes[Math.max(0, passed(passes, qn, startOf) - 1)];
  return from + clamp(0, length - 1e-6, qn - at);
}

/** How ducked, 0 to 1, `elapsed` quarter notes after a kick. A set length stretches the hold and release to it. */
function dip(elapsed, preset, bpm, lengthQn) {
  if (elapsed < 0) return 0;
  const attack = Math.max(1e-6, preset.attackMs * 0.001 * (bpm / 60));
  if (elapsed < attack) return elapsed / attack;
  const scale = lengthQn > 0 ? lengthQn / (preset.holdQn + preset.releaseQn) : 1;
  const x = (elapsed - attack - preset.holdQn * scale) / (preset.releaseQn * scale);
  if (x < 0) return 1;
  if (x >= 1) return 0;
  const end = Math.exp(-preset.curve);
  return (Math.exp(-preset.curve * x) - end) / (1 - end);
}

/** The gain at `qn` in the loop: the deeper of the last kick's dip and the one before it, across the loop's seam. */
function duckGain(duck, qn, loopQn, bpm) {
  const { onsets, velocities, lengthQn } = duck;
  const preset = PRESETS[duck.presetId] || PRESETS.classic;
  const count = onsets.length;
  const next = passed(onsets, qn);
  let gain = 1;
  for (let back = 1; back <= Math.min(2, count); back++) {
    const place = next - back;
    const index = place < 0 ? place + count : place;
    const elapsed = place < 0 ? qn + loopQn - onsets[index] : qn - onsets[index];
    const hit = 1 - preset.velocity * (1 - (velocities.length ? velocities[index] : 1));
    gain = Math.min(gain, Math.pow(10, (-preset.depthDb * duck.amount * hit * dip(elapsed, preset, bpm, lengthQn)) / 20));
  }
  return gain;
}

/** A level for a cycle's number, the same in every pass: the Core's splitmix64. */
function randomLevel(cycle) {
  let z = BigInt.asUintN(64, BigInt(cycle) + 0x9e3779b97f4a7c15n);
  z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
  z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
  return Number((z ^ (z >> 31n)) >> 11n) / 2 ** 53;
}

/** How open Motion is at `qn` in the loop, 0 to 1. */
function openness(motion, place, loopQn, random) {
  const begun = motion.anchors ? passed(motion.anchors, place) : 0;
  const qn = begun > 0 ? place - motion.anchors[begun - 1] : place;
  if (motion.mode === 'sweep') {
    const progress = loopQn > MIN_QN ? qn / loopQn : 0;
    return motion.sweepCurve === 'exp' ? progress * progress : progress;
  }
  const bar = motion.patternQn.length > 0 ? Math.floor(qn / motion.barQn) : 0;
  const period = Math.max(MIN_QN, motion.patternQn.length > 0 ? motion.patternQn[bar % motion.patternQn.length] : motion.rateQn);
  const cycles = (qn - bar * motion.barQn) / period + motion.phase01;
  const whole = Math.floor(cycles);
  const phase = cycles - whole;
  if (motion.shape === 'random') return random(bar * 2 ** 20 + whole);
  if (motion.shape === 'triangle') return Math.abs(1 - 2 * phase);
  if (motion.shape === 'saw') return 1 - phase;
  if (motion.shape === 'square') return phase < 0.5 ? 1 : 0;
  return 0.5 + 0.5 * Math.cos(2 * Math.PI * phase);
}

const hz = (value) => clamp(20, 20000, value);
function cutoff(motion, open) {
  if (motion.mode === 'sweep') {
    const from = hz(motion.sweepFromHz);
    return hz(from * Math.pow(hz(motion.sweepToHz) / from, open * motion.amount));
  }
  return hz(motion.baseHz * Math.pow(2, -motion.depthOct * motion.amount * (1 - open)));
}

/** A volume curve's gain at `seconds` into the loop. Between two points the fader's place moves in a straight line. */
function laneGain(lane, seconds) {
  const next = passed(lane, seconds, timeOf);
  const from = lane[Math.max(0, next - 1)];
  const to = lane[Math.min(next, lane.length - 1)];
  const span = to.time - from.time;
  const place = span > 0 ? from.place + ((to.place - from.place) * (seconds - from.time)) / span : from.place;
  return Math.pow(10, (6 + 20 * Math.log(place)) / 20);
}

/** So many blocks in a row may have a frame number that lags behind: see `place`. */
const LAGS_AT_MOST = 8;

class BusShape extends AudioWorkletProcessor {
  constructor({ processorOptions = {} } = {}) {
    super();
    this.open = true;
    this.shape = processorOptions.shape || { duck: null, motion: null, loopQn: 0 };
    this.clock = processorOptions.clock || null;
    this.next = 0;
    this.lagged = 0;
    this.laneNow = null;
    this.duckGain = 1;
    this.duckStep = 1 - Math.exp(-1 / (0.001 * sampleRate));
    this.motionStep = 1 - Math.exp(-1 / (0.0015 * sampleRate));
    /** The gain, the pan or the cutoff's octave, whichever moves; null until Motion starts. */
    this.moved = null;
    this.moving = '';
    this.filters = [{ a: 0, b: 0 }, { a: 0, b: 0 }];
    this.cycle = -1;
    this.level = 0;
    this.random = (cycle) => {
      if (cycle !== this.cycle) {
        this.cycle = cycle;
        this.level = randomLevel(Math.max(0, cycle));
      }
      return this.level;
    };
    this.port.onmessage = ({ data }) => {
      if (data.close) this.open = false;
      if (data.shape) this.shape = data.shape;
      if (data.clock !== undefined) this.clock = data.clock;
    };
  }

  /**
   * The frame this block begins on. When the page changes the audio graph just then, Chrome gives a new block the number
   * of the one before it, and the next number is right again. A number that stays different is the context's own time.
   */
  place(frames) {
    let frame = currentFrame;
    if (this.next > frame && this.lagged < LAGS_AT_MOST) {
      frame = this.next;
      this.lagged += 1;
    } else this.lagged = 0;
    this.next = frame + frames;
    return frame;
  }

  process([input], [output]) {
    if (!this.open) return false;
    const frames = output[0].length;
    const frame = this.place(frames);
    for (let c = 0; c < output.length; c++) {
      const from = input[c] || input[0];
      if (from) output[c].set(from);
    }
    const { clock } = this;
    const { duck, motion, lane, passes, loopQn } = this.shape;
    if (!clock) {
      // A curve holds its first value while nothing plays, for a note heard as it is drawn.
      if (lane) this.laneNow = laneGain(lane, 0);
      if (lane) for (const channel of output) for (let i = 0; i < frames; i++) channel[i] *= this.laneNow;
      this.duckGain = 1;
      this.moved = null;
      return true;
    }
    // The sound here left its notes `lag` frames ago.
    const first = frame - clock.lag;
    let part = clock.parts[0];
    for (const later of clock.parts) if (later.frame <= first) part = later;
    const perFrame = part.bpm / 60 / sampleRate;
    const start = part.qn + (first - part.frame) * perFrame;
    const place = (i) => {
      const qn = Math.max(0, start + i * perFrame);
      if (passes) return inScene(passes, qn);
      return wrap(clock.window ? clock.window.startBeat + (qn % clock.window.beats) : qn, loopQn);
    };

    if (lane) {
      for (let i = 0; i < frames; i++) {
        const wanted = laneGain(lane, (place(i) * 60) / part.bpm);
        if (this.laneNow === null) this.laneNow = wanted;
        this.laneNow += this.duckStep * (wanted - this.laneNow);
        for (const channel of output) channel[i] *= this.laneNow;
      }
    }

    if (duck && duck.amount > OFF && duck.onsets.length > 0) {
      for (let i = 0; i < frames; i++) {
        this.duckGain += this.duckStep * (duckGain(duck, place(i), loopQn, part.bpm) - this.duckGain);
        for (const channel of output) channel[i] *= this.duckGain;
      }
    } else this.duckGain = 1;

    if (!motion || motion.amount <= OFF) {
      this.moved = null;
      return true;
    }
    const wanted = (i) => {
      const open = openness(motion, place(i), loopQn, this.random);
      if (motion.target === 'amp') return 1 - motion.amount * (1 - open);
      if (motion.target === 'pan') return motion.amount * (2 * open - 1);
      return Math.log2(cutoff(motion, open));
    };
    if (this.moved === null || this.moving !== motion.target) {
      this.moving = motion.target;
      this.moved = wanted(0);
      for (const filter of this.filters) filter.a = filter.b = 0;
    }
    const k = 1 / (0.707 * Math.pow(11.3, motion.resonance01));
    for (let i = 0; i < frames; i++) {
      this.moved += this.motionStep * (wanted(i) - this.moved);
      if (motion.target === 'amp') for (const channel of output) channel[i] *= this.moved;
      else if (motion.target === 'pan') {
        output[0][i] *= Math.min(1, 1 - this.moved);
        output[1][i] *= Math.min(1, 1 + this.moved);
      } else {
        const g = Math.tan((Math.PI * clamp(20, 0.45 * sampleRate, Math.pow(2, this.moved))) / sampleRate);
        const a1 = 1 / (1 + g * (g + k));
        for (let c = 0; c < output.length; c++) {
          const filter = this.filters[c];
          const x = output[c][i];
          const v3 = x - filter.b;
          const v1 = a1 * filter.a + g * a1 * v3;
          const v2 = filter.b + g * a1 * filter.a + g * g * a1 * v3;
          filter.a = 2 * v1 - filter.a;
          filter.b = 2 * v2 - filter.b;
          output[c][i] = motion.filter === 'hp' ? x - k * v1 - v2 : motion.filter === 'bp' ? k * v1 : v2;
        }
      }
    }
    return true;
  }
}

registerProcessor('bus-shape', BusShape);
