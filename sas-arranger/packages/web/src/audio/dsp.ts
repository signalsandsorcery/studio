/**
 * The treatment steps on the phone (S-198): the same five tool steps the
 * cloud compiler runs through sas-audio-tool, on plain Float32Array
 * channels so they're tested without Web Audio.
 *
 * - EXACT (sample for sample): trim-range (banker's-rounded start and length,
 *   zero-padded past the input's end, then reversed when asked) and concat.
 * - APPROXIMATE (good enough to hear the edit; the cloud preview remains the
 *   reference): filter-sweep (a biquad whose cutoff glides), tape-stop (a read
 *   rate falling to a stop over the span), reverb (a compact Freeverb).
 */
export type Channels = Float32Array[];

/** Python's round(): half to even — sas-audio-tool's banker_round. */
export function bankerRound(x: number): number {
  const f = Math.floor(x);
  const frac = x - f;
  if (Math.abs(frac - 0.5) < 1e-12) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

export const framesOf = (channels: Channels): number => channels[0]?.length ?? 0;

/** trim-range: [start, start + length) of the input in frames, zero-padded past its end, reversed when asked. EXACT. */
export function trimRange(input: Channels, sampleRate: number, bpm: number, startBeat: number, durationBeats: number, reverse = false): Channels {
  const spb = (60 / bpm) * sampleRate;
  const start = bankerRound(startBeat * spb);
  const length = Math.max(0, bankerRound(durationBeats * spb));
  return input.map((src) => {
    const out = new Float32Array(length);
    const from = Math.max(0, start);
    const to = Math.min(src.length, start + length);
    if (to > from) out.set(src.subarray(from, to), from - start);
    if (reverse) out.reverse();
    return out;
  });
}

/** concat: the inputs back to back (channel counts follow the first). EXACT. */
export function concat(inputs: Channels[]): Channels {
  const channels = inputs[0]?.length ?? 0;
  const total = inputs.reduce((n, c) => n + framesOf(c), 0);
  return Array.from({ length: channels }, (_, ch) => {
    const out = new Float32Array(total);
    let at = 0;
    for (const input of inputs) {
      const src = input[ch] ?? input[0];
      if (src) out.set(src, at);
      at += framesOf(input);
    }
    return out;
  });
}

/**
 * filter-sweep: a 12 dB/oct biquad (RBJ, Q = 1/√2) whose cutoff glides from
 * startHz to endHz over the input — exponentially (default) or linearly.
 * APPROXIMATE (the tool's filter differs in detail; the sweep is the same).
 */
export function filterSweep(input: Channels, sampleRate: number, type: 'highpass' | 'lowpass', startHz: number, endHz: number, curve = 'exp'): Channels {
  const n = framesOf(input);
  const nyquist = sampleRate / 2 - 1;
  const cutoffAt = (i: number): number => {
    const t = n > 1 ? i / (n - 1) : 0;
    const hz = curve === 'linear' ? startHz + (endHz - startHz) * t : startHz * Math.pow(Math.max(endHz, 1) / Math.max(startHz, 1), t);
    return Math.min(nyquist, Math.max(10, hz));
  };
  const BLOCK = 32;
  return input.map((src) => {
    const out = new Float32Array(n);
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let a1 = 0;
    let a2 = 0;
    for (let i = 0; i < n; i++) {
      if (i % BLOCK === 0) {
        const w0 = (2 * Math.PI * cutoffAt(i)) / sampleRate;
        const cos = Math.cos(w0);
        const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
        const a0 = 1 + alpha;
        if (type === 'lowpass') {
          b0 = (1 - cos) / 2 / a0;
          b1 = (1 - cos) / a0;
          b2 = b0;
        } else {
          b0 = (1 + cos) / 2 / a0;
          b1 = -(1 + cos) / a0;
          b2 = b0;
        }
        a1 = (-2 * cos) / a0;
        a2 = (1 - alpha) / a0;
      }
      const x0 = src[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      out[i] = y0;
      x2 = x1;
      x1 = x0;
      y2 = y1;
      y1 = y0;
    }
    return out;
  });
}

/**
 * tape-stop ("stop"): the last `spanSeconds` of the input slow to a halt —
 * the read rate falls from 1 to 0 (exponential ease) and what's left is
 * silence; the length stays the same. APPROXIMATE.
 */
export function tapeStop(input: Channels, sampleRate: number, spanSeconds: number): Channels {
  const n = framesOf(input);
  const span = Math.min(n, Math.max(1, Math.round(spanSeconds * sampleRate)));
  const begin = n - span;
  return input.map((src) => {
    const out = new Float32Array(n);
    out.set(src.subarray(0, begin));
    let pos = begin;
    for (let i = 0; i < span; i++) {
      const t = i / span;
      const rate = Math.pow(1 - t, 2); // eases to a stop
      const k = Math.floor(pos);
      if (k + 1 >= n) break;
      const frac = pos - k;
      // The level dies with the motor: no held DC at the end.
      out[begin + i] = (src[k] * (1 - frac) + src[k + 1] * frac) * Math.sqrt(rate);
      pos += rate;
    }
    return out;
  });
}

/**
 * reverb: a compact Freeverb (8 damped combs + 4 allpasses per channel,
 * stereo-spread), wet mixed over dry — the tool's Pedalboard Reverb is
 * Freeverb too; tunings scaled from 44.1 kHz. The output rings on past the
 * input by the tail. APPROXIMATE.
 */
export function reverb(input: Channels, sampleRate: number, roomSize: number, damping: number, wetLevel: number, tailSeconds = 1.5): Channels {
  const COMBS = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
  const ALLPASSES = [556, 441, 341, 225];
  const scale = sampleRate / 44100;
  const n = framesOf(input) + Math.round(tailSeconds * sampleRate);
  const feedback = 0.7 + 0.28 * Math.min(1, Math.max(0, roomSize));
  const damp = 0.4 * Math.min(1, Math.max(0, damping));
  const dry = 1 - 0.5 * Math.min(1, Math.max(0, wetLevel));
  return input.map((src, ch) => {
    const spread = ch === 0 ? 0 : 23;
    const combs = COMBS.map((len) => ({ buf: new Float32Array(Math.round((len + spread) * scale)), i: 0, store: 0 }));
    const passes = ALLPASSES.map((len) => ({ buf: new Float32Array(Math.round((len + spread) * scale)), i: 0 }));
    const out = new Float32Array(n);
    for (let t = 0; t < n; t++) {
      const x = t < src.length ? src[t] * 0.015 : 0;
      let acc = 0;
      for (const c of combs) {
        const y = c.buf[c.i];
        c.store = y * (1 - damp) + c.store * damp;
        c.buf[c.i] = x + c.store * feedback;
        c.i = (c.i + 1) % c.buf.length;
        acc += y;
      }
      for (const a of passes) {
        const b = a.buf[a.i];
        a.buf[a.i] = acc + b * 0.5;
        a.i = (a.i + 1) % a.buf.length;
        acc = b - acc;
      }
      out[t] = acc * wetLevel * 3 + (t < src.length ? src[t] * dry : 0);
    }
    return out;
  });
}
