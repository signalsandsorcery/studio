//! `convert`: sample-rate conversion by band-limited (windowed-sinc) interpolation.
//!
//! Method (Smith, "Digital Audio Resampling Home Page" / "The Bandlimited Interpolation
//! Algorithm", CCRMA; Kaiser window design from Kaiser & Schafer, "On the use of the
//! I0-sinh window for spectrum analysis", IEEE TASSP 28(1), 1980, and Oppenheim & Schafer,
//! "Discrete-Time Signal Processing", 3rd ed., section 7.6):
//!
//! - Output frame `n` sits at input time `t = n * in_rate / out_rate`. Its value is
//!   `sum_j x[j] * h(j - t)` over the input frames `j` within the kernel's half-width.
//! - `h(x) = fc * sinc(fc * x) * kaiser(x / half_width)`. `fc` is the cutoff as a fraction of
//!   the input Nyquist: `0.965 * min(1, out_rate / in_rate)`. That is centred between the
//!   passband edge (0.93 of the lower Nyquist, 20.5 kHz at 44.1 kHz) and the lower Nyquist
//!   itself, where the stopband starts. Below 0.93 the response is flat. At and above the
//!   lower Nyquist it is at least `STOPBAND_DB` down, so neither aliases nor images reach
//!   the passband.
//! - Kaiser `beta = 0.1102 * (A - 8.7)` for `A` = `STOPBAND_DB`. The length comes from
//!   `(A - 7.95) / (14.36 * transition)` with the transition (0.07 of the lower Nyquist) in
//!   cycles per sample.
//! - Coefficients are tabulated per phase in f64. When the reduced ratio
//!   `out / gcd(in, out)` is small enough for the table (every common pair: 44.1/48/88.2/96/
//!   192 kHz), every output phase is in the table and nothing is interpolated. Otherwise
//!   the table holds `PHASES` phases and adjacent rows are blended linearly.
//! - Sums run in f64. Output is f32, which is not clamped, so inter-sample overs survive.
//!
//! The kernel is symmetric and centred, so there is no delay. The output is
//! `round(frames * out / in)` frames long and the input is taken as silent past its ends.
//! Streaming: input is pushed frame by frame and outputs are produced as soon as their
//! window is complete. Only about one kernel length of input is held, plus the table.

/// Stopband attenuation of the kernel, dB.
pub const STOPBAND_DB: f64 = 140.0;
/// Passband edge as a fraction of the lower of the two Nyquist frequencies.
const PASS_EDGE: f64 = 0.93;
/// Phases tabulated when the exact ratio does not fit.
const PHASES: usize = 4096;
/// Most coefficients held in the table (f64), 16 MiB.
const MAX_TABLE: usize = 2 * 1024 * 1024;
/// Drop consumed input once this many frames sit unused at the front.
const TRIM_FRAMES: usize = 1 << 15;

fn gcd(a: u64, b: u64) -> u64 {
    if b == 0 {
        a
    } else {
        gcd(b, a % b)
    }
}

/// Zeroth-order modified Bessel function of the first kind (power series).
fn bessel_i0(x: f64) -> f64 {
    let q = x * x / 4.0;
    let (mut sum, mut term, mut k) = (1.0f64, 1.0f64, 1.0f64);
    loop {
        term *= q / (k * k);
        sum += term;
        if term < sum * 1e-17 {
            return sum;
        }
        k += 1.0;
    }
}

fn sinc(x: f64) -> f64 {
    if x.abs() < 1e-12 {
        1.0
    } else {
        let p = std::f64::consts::PI * x;
        p.sin() / p
    }
}

/// `sum w[k] * x[k]` in f64, four running sums (independent chains the compiler can
/// vectorize).
fn dot(w: &[f64], x: &[f32]) -> f64 {
    let mut acc = [0.0f64; 4];
    let (wc, wr) = w.as_chunks::<4>();
    let (xc, xr) = x.as_chunks::<4>();
    for (w4, x4) in wc.iter().zip(xc) {
        for j in 0..4 {
            acc[j] += w4[j] * f64::from(x4[j]);
        }
    }
    let mut sum = (acc[0] + acc[1]) + (acc[2] + acc[3]);
    for (a, b) in wr.iter().zip(xr) {
        sum += a * f64::from(*b);
    }
    sum
}

/// The streaming resampler for one file.
pub struct Resampler {
    ch: usize,
    passthrough: bool,
    /// Input frames per output frame, as the reduced fraction `step_num / step_den`.
    step_num: u64,
    step_den: u64,
    /// Kernel half-length in taps: frames `i - half + 1 ..= i + half` around `floor(t)`.
    half: usize,
    /// Rows of `2 * half` taps; `rows` phases plus one extra row for blending.
    table: Vec<f64>,
    rows: usize,
    exact: bool,
    /// Planar input from absolute frame `base`.
    inp: Vec<Vec<f32>>,
    base: usize,
    received: usize,
    /// Next output frame.
    n: u64,
    out: Vec<f32>,
    /// One blended row, when the table is not exact.
    blend: Vec<f64>,
}

impl Resampler {
    /// A resampler from `in_rate` to `out_rate` for `channels` channels.
    pub fn new(in_rate: u32, out_rate: u32, channels: usize) -> Self {
        let ch = channels.max(1);
        let g = gcd(u64::from(in_rate), u64::from(out_rate)).max(1);
        let (step_num, step_den) = (u64::from(in_rate) / g, u64::from(out_rate) / g);
        let mut r = Self {
            ch,
            passthrough: in_rate == out_rate,
            step_num,
            step_den,
            half: 0,
            table: Vec::new(),
            rows: 0,
            exact: true,
            inp: vec![Vec::new(); ch],
            base: 0,
            received: 0,
            n: 0,
            out: vec![0.0; ch],
            blend: Vec::new(),
        };
        if r.passthrough {
            return r;
        }
        let ratio = f64::from(out_rate) / f64::from(in_rate);
        let down = ratio.min(1.0);
        let fc = (PASS_EDGE + 1.0) / 2.0 * down;
        // Transition in cycles per input sample.
        let transition = (1.0 - PASS_EDGE) * 0.5 * down;
        let len = (STOPBAND_DB - 7.95) / (14.36 * transition);
        let half_width = len / 2.0;
        let half = half_width.ceil() as usize + 1;
        let beta = 0.1102 * (STOPBAND_DB - 8.7);
        let i0b = bessel_i0(beta);
        let taps = 2 * half;
        let (rows, exact) = match usize::try_from(step_den) {
            Ok(l) if (l + 1) * taps <= MAX_TABLE => (l, true),
            _ => (PHASES.min(MAX_TABLE / taps - 1).max(1), false),
        };
        let mut table = vec![0.0f64; (rows + 1) * taps];
        for row in 0..=rows {
            let frac = row as f64 / rows as f64;
            for k in 0..taps {
                // Tap k reads frame floor(t) - half + 1 + k, at offset x from t.
                let x = k as f64 - (half as f64 - 1.0) - frac;
                let u = x / half_width;
                let w = if u.abs() < 1.0 {
                    bessel_i0(beta * (1.0 - u * u).sqrt()) / i0b
                } else {
                    0.0
                };
                table[row * taps + k] = fc * sinc(fc * x) * w;
            }
        }
        r.half = half;
        r.table = table;
        r.rows = rows;
        r.exact = exact;
        r.blend = vec![0.0; taps];
        r
    }

    /// Feed one input frame; `out` gets each finished output frame.
    pub fn push(&mut self, frame: &[f32], out: &mut impl FnMut(&[f32])) {
        self.received += 1;
        if self.passthrough {
            out(frame);
            return;
        }
        for (c, s) in frame.iter().take(self.ch).enumerate() {
            self.inp[c].push(*s);
        }
        while self.ready_through() <= self.received {
            self.produce(out);
        }
        self.trim();
    }

    /// The input has ended: produce the rest. Returns the output length in frames.
    pub fn finish(&mut self, out: &mut impl FnMut(&[f32])) -> u64 {
        if self.passthrough {
            return self.received as u64;
        }
        let total = ((self.received as u128 * self.step_den as u128 + self.step_num as u128 / 2)
            / self.step_num as u128) as u64;
        while self.n < total {
            self.produce(out);
        }
        total
    }

    /// The first input frame past what output `n` reads (exclusive end).
    fn ready_through(&self) -> usize {
        let i = (self.n * self.step_num / self.step_den) as usize;
        i + self.half + 1
    }

    fn produce(&mut self, out: &mut impl FnMut(&[f32])) {
        let num = self.n * self.step_num;
        let i = (num / self.step_den) as usize;
        let phase = num % self.step_den;
        let taps = 2 * self.half;
        let (row, alpha) = if self.exact {
            (phase as usize, 0.0)
        } else {
            let p = phase as f64 / self.step_den as f64 * self.rows as f64;
            let r = (p.floor() as usize).min(self.rows - 1);
            (r, p - r as f64)
        };
        let coef: &[f64] = if alpha == 0.0 {
            &self.table[row * taps..(row + 1) * taps]
        } else {
            let (lo, hi) = self.table[row * taps..(row + 2) * taps].split_at(taps);
            for ((w, a), b) in self.blend.iter_mut().zip(lo).zip(hi) {
                *w = a + alpha * (b - a);
            }
            &self.blend
        };
        // Taps k0..k1 read held input (absolute frame of tap 0 is i + 1 - half); the rest
        // read silence before the start or past the end.
        let first = i as i64 + 1 - self.half as i64;
        let held = self.inp[0].len() as i64;
        let k0 = (self.base as i64 - first).clamp(0, taps as i64) as usize;
        let k1 = (self.base as i64 + held - first).clamp(k0 as i64, taps as i64) as usize;
        let s0 = (first + k0 as i64 - self.base as i64).max(0) as usize;
        for (c, o) in self.out.iter_mut().enumerate() {
            *o = dot(&coef[k0..k1], &self.inp[c][s0..s0 + (k1 - k0)]) as f32;
        }
        out(&self.out);
        self.n += 1;
    }

    /// Drop input no later output reads.
    fn trim(&mut self) {
        let i = (self.n * self.step_num / self.step_den) as usize;
        let low = (i + 1).saturating_sub(self.half);
        let drop = low.saturating_sub(self.base);
        if drop >= TRIM_FRAMES {
            for x in &mut self.inp {
                x.drain(..drop);
            }
            self.base += drop;
        }
    }
}

/// Resample interleaved `data` in memory (tests and small callers).
pub fn resample(data: &[f32], in_rate: u32, out_rate: u32, channels: usize) -> Vec<f32> {
    let mut r = Resampler::new(in_rate, out_rate, channels);
    let mut out = Vec::new();
    for f in data.chunks_exact(channels) {
        r.push(f, &mut |o| out.extend_from_slice(o));
    }
    r.finish(&mut |o| out.extend_from_slice(o));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bessel_matches_known_values() {
        // Abramowitz & Stegun table 9.8: I0(1) = 1.266065878, I0(5) = 27.23987182.
        assert!((bessel_i0(1.0) - 1.266_065_878).abs() < 1e-9);
        assert!((bessel_i0(5.0) - 27.239_871_82).abs() < 1e-7);
    }

    #[test]
    fn length_is_rounded_ratio() {
        for (n, a, b) in [
            (44_100usize, 44_100u32, 48_000u32),
            (1001, 48_000, 44_100),
            (7, 22_050, 96_000),
            (0, 44_100, 48_000),
        ] {
            let x = vec![0.1f32; n * 2];
            let y = resample(&x, a, b, 2);
            let want = (n as f64 * f64::from(b) / f64::from(a)).round() as usize;
            assert_eq!(y.len(), want * 2, "{n} {a}->{b}");
        }
    }

    #[test]
    fn same_rate_is_bit_exact() {
        let x: Vec<f32> = (0..999).map(|i| (i as f32 * 0.37).sin()).collect();
        assert_eq!(resample(&x, 48_000, 48_000, 3), x);
    }

    #[test]
    fn every_phase_has_unity_dc_gain() {
        for (a, b) in [(44_100, 48_000), (48_000, 44_100), (44_100, 44_101)] {
            let r = Resampler::new(a, b, 1);
            let taps = 2 * r.half;
            for row in 0..=r.rows {
                let s: f64 = r.table[row * taps..(row + 1) * taps].iter().sum();
                assert!((s - 1.0).abs() < 1e-6, "{a}->{b} row {row}: {s}");
            }
        }
    }
}
