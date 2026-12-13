//! `time-stretch`: change tempo, keep pitch, by WSOLA (waveform-similarity overlap-add).
//!
//! Method (Verhelst & Roelands, "An overlap-add technique based on waveform similarity (WSOLA)
//! for high quality time-scale modification of speech", ICASSP 1993): output frames of `n`
//! samples are overlap-added every `hs = n / 2` samples under a periodic Hann window (which sums
//! to exactly one at that hop). Frame `k` is read from the input near the nominal position
//! `k * hs * rate`; within `+-tol` of it the read position is the one whose waveform best
//! matches the natural continuation of the previous frame (the input that followed it), by
//! normalized cross-correlation. Segments are copied unaltered, so pitch is preserved
//! exactly; only how often material is repeated or skipped changes.
//!
//! Stereo stays phase-coherent: the read position is chosen once per frame from the mono mixdown
//! and applied to every channel, so inter-channel time and phase differences are copied as they
//! are.
//!
//! Streaming: input frames are pushed one at a time and output is handed out as soon as it is
//! final, holding only a few frames of input and output (the input is trimmed behind the
//! lowest position any later frame can read). The output length is `round(input / rate)`;
//! output past what the input seen so far can promise is held back until [`Stretcher::finish`]
//! knows the input length.

use std::sync::Arc;

use rustfft::num_complex::Complex;
use rustfft::{Fft, FftPlanner};

/// Slowest accepted rate (target BPM / source BPM): four times as long.
pub const MIN_RATE: f64 = 0.25;
/// Fastest accepted rate: a quarter of the length.
pub const MAX_RATE: f64 = 4.0;

/// Frame length in seconds (rounded to an even number of samples).
const FRAME_SECONDS: f64 = 0.035;
/// Search half-width in seconds.
const TOLERANCE_SECONDS: f64 = 0.008;
/// Drop consumed input once this many frames sit unused at the front of the buffer.
const TRIM_FRAMES: usize = 1 << 15;

/// The streaming stretcher for one file.
pub struct Stretcher {
    ch: usize,
    rate: f64,
    passthrough: bool,
    n: usize,
    hs: usize,
    tol: usize,
    win: Vec<f32>,
    first_win: Vec<f32>,
    fft_len: usize,
    fwd: Arc<dyn Fft<f32>>,
    inv: Arc<dyn Fft<f32>>,
    spec_t: Vec<Complex<f32>>,
    spec_x: Vec<Complex<f32>>,
    scratch: Vec<Complex<f32>>,
    /// Interleaved input from absolute frame `base`.
    inp: Vec<f32>,
    /// Mono mixdown of `inp`.
    mono: Vec<f32>,
    base: usize,
    received: usize,
    ended: bool,
    /// Next output frame (hop) index.
    k: usize,
    /// Read position of frame `k - 1`.
    prev: usize,
    /// Overlap-add accumulator: `n` frames from output position `k * hs`.
    acc: Vec<f32>,
    /// Final output not yet handed out.
    ready: Vec<f32>,
    emitted: usize,
}

impl Stretcher {
    /// A stretcher for `channels` channels at `sample_rate`, playing `rate` times as fast
    /// (`MIN_RATE..=MAX_RATE`; the caller checks the range).
    pub fn new(sample_rate: u32, channels: usize, rate: f64) -> Self {
        let sr = f64::from(sample_rate);
        let hs = ((FRAME_SECONDS * sr / 2.0).round() as usize).max(16);
        let n = 2 * hs;
        let tol = ((TOLERANCE_SECONDS * sr).round() as usize).max(4);
        // Periodic Hann: w[i] + w[i + hs] == 1.
        let win: Vec<f32> = (0..n)
            .map(|i| (0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n as f64).cos()) as f32)
            .collect();
        // The first frame has no predecessor to cross-fade with: flat over its first half.
        let mut first_win = win.clone();
        first_win[..hs].fill(1.0);
        let fft_len = (n + 2 * tol).next_power_of_two();
        let mut planner = FftPlanner::<f32>::new();
        let fwd = planner.plan_fft_forward(fft_len);
        let inv = planner.plan_fft_inverse(fft_len);
        let scratch_len = fwd
            .get_inplace_scratch_len()
            .max(inv.get_inplace_scratch_len());
        Self {
            ch: channels.max(1),
            rate,
            passthrough: (rate - 1.0).abs() < 1e-12,
            n,
            hs,
            tol,
            win,
            first_win,
            fft_len,
            fwd,
            inv,
            spec_t: vec![Complex::new(0.0, 0.0); fft_len],
            spec_x: vec![Complex::new(0.0, 0.0); fft_len],
            scratch: vec![Complex::new(0.0, 0.0); scratch_len],
            inp: Vec::new(),
            mono: Vec::new(),
            base: 0,
            received: 0,
            ended: false,
            k: 0,
            prev: 0,
            acc: vec![0.0; n * channels.max(1)],
            ready: Vec::new(),
            emitted: 0,
        }
    }

    /// Feed one input frame; `out` gets interleaved output as it becomes final.
    pub fn push(&mut self, frame: &[f32], out: &mut impl FnMut(&[f32])) {
        self.received += 1;
        if self.passthrough {
            self.emitted += 1;
            out(frame);
            return;
        }
        self.inp.extend_from_slice(frame);
        self.mono.push(crate::audio::mono_of(frame));
        self.run(out);
    }

    /// The input has ended: hand out the rest. Returns the output length in frames,
    /// `round(input frames / rate)`.
    pub fn finish(&mut self, out: &mut impl FnMut(&[f32])) -> usize {
        if self.passthrough {
            return self.emitted;
        }
        self.ended = true;
        let target = self.target();
        self.run(out);
        // Frames past the end read silence; make enough to cover the target.
        while self.emitted + self.ready.len() / self.ch < target {
            self.frame();
        }
        self.emit(out);
        target
    }

    fn target(&self) -> usize {
        (self.received as f64 / self.rate).round() as usize
    }

    fn nominal(&self, k: usize) -> usize {
        (k as f64 * self.hs as f64 * self.rate).round() as usize
    }

    /// Process every frame the input seen so far allows.
    fn run(&mut self, out: &mut impl FnMut(&[f32])) {
        loop {
            let need = if self.k == 0 {
                self.n
            } else {
                (self.nominal(self.k) + self.tol + self.n).max(self.prev + self.hs + self.n)
            };
            if self.received < need {
                break;
            }
            self.frame();
        }
        self.emit(out);
        self.trim();
    }

    /// Hand out final output, up to what the input length can already promise.
    fn emit(&mut self, out: &mut impl FnMut(&[f32])) {
        let limit = if self.ended {
            self.target()
        } else {
            (self.received as f64 / self.rate).floor() as usize
        };
        let have = self.ready.len() / self.ch;
        let m = have.min(limit.saturating_sub(self.emitted));
        if m > 0 {
            out(&self.ready[..m * self.ch]);
            self.emitted += m;
        }
        if self.ended {
            self.ready.clear();
        } else {
            self.ready.drain(..m * self.ch);
        }
    }

    /// Drop input no later frame can read.
    fn trim(&mut self) {
        let low = self
            .nominal(self.k)
            .saturating_sub(self.tol)
            .min(self.prev + self.hs);
        let drop = low.saturating_sub(self.base);
        if drop >= TRIM_FRAMES {
            self.inp.drain(..drop * self.ch);
            self.mono.drain(..drop);
            self.base += drop;
        }
    }

    #[inline]
    fn mono_at(&self, abs: usize) -> f32 {
        abs.checked_sub(self.base)
            .and_then(|i| self.mono.get(i))
            .copied()
            .unwrap_or(0.0)
    }

    /// Overlap-add frame `k` and move the finished hop to `ready`.
    fn frame(&mut self) {
        let pos = if self.k == 0 {
            0
        } else {
            self.best(self.nominal(self.k))
        };
        let win = if self.k == 0 {
            &self.first_win
        } else {
            &self.win
        };
        let ch = self.ch;
        for (i, w) in win.iter().enumerate() {
            let src = (pos + i)
                .checked_sub(self.base)
                .filter(|j| *j < self.mono.len());
            if let Some(j) = src {
                for c in 0..ch {
                    self.acc[i * ch + c] += w * self.inp[j * ch + c];
                }
            }
        }
        self.ready.extend_from_slice(&self.acc[..self.hs * ch]);
        self.acc.copy_within(self.hs * ch.., 0);
        let tail = self.acc.len() - self.hs * ch;
        self.acc[tail..].fill(0.0);
        self.prev = pos;
        self.k += 1;
    }

    /// The read position within `nominal +- tol` whose waveform best continues the previous
    /// frame (maximum normalized cross-correlation of the mono mixdown).
    fn best(&mut self, nominal: usize) -> usize {
        let lo = nominal.saturating_sub(self.tol);
        let lags = nominal + self.tol - lo + 1;
        let region = self.n + lags - 1;
        let tstart = self.prev + self.hs;
        let mut t_energy = 0.0f64;
        for i in 0..self.fft_len {
            let t = if i < self.n {
                self.mono_at(tstart + i)
            } else {
                0.0
            };
            t_energy += f64::from(t) * f64::from(t);
            self.spec_t[i] = Complex::new(t, 0.0);
            let x = if i < region {
                self.mono_at(lo + i)
            } else {
                0.0
            };
            self.spec_x[i] = Complex::new(x, 0.0);
        }
        if t_energy < 1e-10 * self.n as f64 {
            return nominal;
        }
        self.fwd
            .process_with_scratch(&mut self.spec_t, &mut self.scratch);
        self.fwd
            .process_with_scratch(&mut self.spec_x, &mut self.scratch);
        for (x, t) in self.spec_x.iter_mut().zip(&self.spec_t) {
            *x *= t.conj();
        }
        self.inv
            .process_with_scratch(&mut self.spec_x, &mut self.scratch);
        // spec_x[l].re (scaled by fft_len) = sum_i t[i] * x[lo + l + i].
        let mut energy = 0.0f64;
        for i in 0..self.n {
            let x = f64::from(self.mono_at(lo + i));
            energy += x * x;
        }
        let floor = 1e-10 * self.n as f64;
        let mut best = nominal;
        let mut best_score = f64::NEG_INFINITY;
        for l in 0..lags {
            if l > 0 {
                let out = f64::from(self.mono_at(lo + l - 1));
                let inn = f64::from(self.mono_at(lo + l - 1 + self.n));
                energy = (energy - out * out + inn * inn).max(0.0);
            }
            if energy <= floor {
                continue;
            }
            let score = f64::from(self.spec_x[l].re) / energy.sqrt();
            if score > best_score {
                best_score = score;
                best = lo + l;
            }
        }
        best
    }
}

/// Stretch interleaved `data` in memory (tests and small callers).
pub fn stretch(data: &[f32], sample_rate: u32, channels: usize, rate: f64) -> Vec<f32> {
    let mut s = Stretcher::new(sample_rate, channels, rate);
    let mut out = Vec::new();
    for f in data.chunks_exact(channels) {
        s.push(f, &mut |o| out.extend_from_slice(o));
    }
    s.finish(&mut |o| out.extend_from_slice(o));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn length_is_input_over_rate() {
        for (frames, rate) in [(44_100usize, 1.25), (44_100, 0.8), (1000, 2.0), (10, 0.5)] {
            let x: Vec<f32> = (0..frames).map(|i| (i as f32 * 0.01).sin()).collect();
            let y = stretch(&x, 44_100, 1, rate);
            assert_eq!(y.len(), (frames as f64 / rate).round() as usize, "{rate}");
        }
    }

    #[test]
    fn rate_one_is_bit_exact() {
        let x: Vec<f32> = (0..5000)
            .map(|i| ((i * 7919) % 1000) as f32 / 1000.0)
            .collect();
        assert_eq!(stretch(&x, 48_000, 2, 1.0), x);
    }

    #[test]
    fn empty_input_gives_empty_output() {
        assert!(stretch(&[], 44_100, 2, 1.5).is_empty());
    }
}
