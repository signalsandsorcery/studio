//! Tempo estimation for `analyze`.
//!
//! Method (published sources):
//! 1. Onset-strength envelope: half-wave-rectified spectral flux of the log-compressed magnitude
//!    spectrum (Bello et al., "A Tutorial on Onset Detection in Music Signals", IEEE TSAP 13(5),
//!    2005, section III-B), on a mono mixdown with ~23 ms Hann frames every ~5 ms, then the local
//!    mean (1 s) removed and the result half-wave rectified.
//! 2. Tempo: the autocorrelation of that envelope (computed by FFT), weighted by a log-Gaussian
//!    tempo prior centred on 120 BPM (Ellis, "Beat Tracking by Dynamic Programming", JNMR 36(1),
//!    2007, section 3.1), searched over 60-200 BPM.
//! 3. Refinement: the coarse estimate is refined to 0.01 BPM by summing the interpolated
//!    autocorrelation at the first multiples of the beat period (a comb over the lag axis), which
//!    turns the frame-rate lag resolution into sub-frame tempo resolution.
//!
//! Returns 0.0 when there is no usable rhythm (silence, too short, flat envelope); the app reads
//! a bpm that is not > 0 as "no reading".

use rustfft::num_complex::Complex;
use rustfft::FftPlanner;

use crate::spectrum::Stft;

const MIN_BPM: f64 = 60.0;
const MAX_BPM: f64 = 200.0;
/// Envelopes shorter than this many seconds give no reading.
const MIN_SECONDS: f64 = 2.0;

/// Streaming builder of the onset-strength envelope: feed mono samples, then [`finish`].
///
/// [`finish`]: OnsetEnvelope::finish
pub struct OnsetEnvelope {
    stft: Stft,
    n: usize,
    hop: usize,
    frame_rate: f64,
    /// Log-compressed spectrum of the previous frame (empty before the first frame).
    prev: Vec<f64>,
    cur: Vec<f64>,
    flux: Vec<f64>,
}

impl OnsetEnvelope {
    /// A builder for audio at `rate` Hz: ~23 ms Hann frames (rounded up to a power of two) every
    /// ~5 ms.
    pub fn new(rate: u32) -> Self {
        let rate_f = f64::from(rate);
        let n = ((rate_f * 0.023).round() as usize)
            .next_power_of_two()
            .max(64);
        let hop = ((rate_f * 0.005).round() as usize).max(1);
        Self {
            stft: Stft::new(n, hop),
            n,
            hop,
            frame_rate: rate_f / hop as f64,
            prev: Vec::new(),
            cur: Vec::new(),
            flux: Vec::new(),
        }
    }

    /// STFT frame length in samples.
    pub fn frame_len(&self) -> usize {
        self.n
    }

    /// STFT hop in samples (envelope value `i` is the frame starting at sample `i * hop`).
    pub fn hop(&self) -> usize {
        self.hop
    }

    fn frame(prev: &mut Vec<f64>, cur: &mut Vec<f64>, flux: &mut Vec<f64>, mags: &[f32]) {
        cur.clear();
        cur.extend(mags.iter().map(|&m| (1.0 + 1000.0 * f64::from(m)).ln()));
        let v = if prev.is_empty() {
            0.0
        } else {
            cur.iter()
                .zip(prev.iter())
                .map(|(a, b)| (a - b).max(0.0))
                .sum()
        };
        flux.push(v);
        std::mem::swap(prev, cur);
    }

    /// Add one mono sample.
    pub fn push(&mut self, s: f32) {
        let Self {
            stft,
            prev,
            cur,
            flux,
            ..
        } = self;
        stft.push(s, &mut |m: &[f32]| Self::frame(prev, cur, flux, m));
    }

    /// The envelope (local ~1 s mean removed, half-wave rectified) and its frame rate in Hz.
    pub fn finish(self) -> (Vec<f64>, f64) {
        let Self {
            stft,
            frame_rate,
            mut prev,
            mut cur,
            mut flux,
            ..
        } = self;
        stft.finish(&mut |m: &[f32]| Self::frame(&mut prev, &mut cur, &mut flux, m));
        (detrend(&flux, frame_rate), frame_rate)
    }
}

/// Remove the local mean over ~1 s and half-wave rectify.
fn detrend(flux: &[f64], frame_rate: f64) -> Vec<f64> {
    let half = (frame_rate * 0.5).round() as usize;
    let mut prefix = vec![0.0f64; flux.len() + 1];
    for (i, v) in flux.iter().enumerate() {
        prefix[i + 1] = prefix[i] + v;
    }
    (0..flux.len())
        .map(|i| {
            let lo = i.saturating_sub(half);
            let hi = (i + half + 1).min(flux.len());
            let mean = (prefix[hi] - prefix[lo]) / (hi - lo) as f64;
            (flux[i] - mean).max(0.0)
        })
        .collect()
}

/// Onset-strength envelope of `signal` and its frame rate in Hz.
pub fn onset_envelope(signal: &[f32], rate: u32) -> (Vec<f64>, f64) {
    let mut b = OnsetEnvelope::new(rate);
    for &s in signal {
        b.push(s);
    }
    b.finish()
}

/// Autocorrelation of `x` for lags 0..x.len(), via FFT with zero padding.
fn autocorrelation(x: &[f64]) -> Vec<f64> {
    let n = (x.len() * 2).next_power_of_two();
    let mut planner = FftPlanner::<f64>::new();
    let fwd = planner.plan_fft_forward(n);
    let inv = planner.plan_fft_inverse(n);
    let mut buf: Vec<Complex<f64>> = (0..n)
        .map(|i| Complex::new(x.get(i).copied().unwrap_or(0.0), 0.0))
        .collect();
    fwd.process(&mut buf);
    for c in &mut buf {
        *c = Complex::new(c.norm_sqr(), 0.0);
    }
    inv.process(&mut buf);
    buf[..x.len()].iter().map(|c| c.re / n as f64).collect()
}

/// Unbiased autocorrelation at a fractional lag (linear interpolation).
fn ac_at(ac: &[f64], lag: f64) -> f64 {
    let lo = lag.floor() as usize;
    if lo + 1 >= ac.len() {
        return 0.0;
    }
    let frac = lag - lo as f64;
    let len = ac.len() as f64;
    let a = ac[lo] / (len - lo as f64);
    let b = ac[lo + 1] / (len - (lo + 1) as f64);
    a + (b - a) * frac
}

/// Ellis (2007) log-Gaussian tempo prior: centre 120 BPM, 1 octave standard deviation.
fn prior(bpm: f64) -> f64 {
    let octaves = (bpm / 120.0).log2();
    (-0.5 * octaves * octaves).exp()
}

/// Comb score of `bpm`: the interpolated autocorrelation summed over the first beat multiples
/// that fit in the first half of the envelope.
fn comb_score(ac: &[f64], frame_rate: f64, bpm: f64) -> f64 {
    let period = 60.0 * frame_rate / bpm;
    let limit = ac.len() as f64 / 2.0;
    let mut sum = 0.0;
    let mut k = 1.0;
    while k * period < limit && k <= 32.0 {
        sum += ac_at(ac, k * period);
        k += 1.0;
    }
    sum / (k - 1.0).max(1.0)
}

/// Estimate the tempo in BPM, rounded to 0.01, from a file's onset envelope (see
/// [`OnsetEnvelope`]) and its duration; 0.0 = no reading.
pub fn estimate_bpm(env: &[f64], frame_rate: f64, duration_seconds: f64) -> f64 {
    if duration_seconds < MIN_SECONDS {
        return 0.0;
    }
    let ac = autocorrelation(env);
    // Coarse search on a 0.5 BPM grid.
    let mut best = (0.0f64, f64::MIN);
    let mut bpm = MIN_BPM;
    while bpm <= MAX_BPM {
        let s = prior(bpm) * comb_score(&ac, frame_rate, bpm);
        if s > best.1 {
            best = (bpm, s);
        }
        bpm += 0.5;
    }
    if best.1 <= 0.0 {
        return 0.0;
    }
    // Fine search: +-1 BPM around the coarse peak on a 0.01 BPM grid.
    let centre = best.0;
    let mut fine = (centre, f64::MIN);
    for step in -100..=100 {
        let bpm = centre + f64::from(step) * 0.01;
        if !(MIN_BPM..=MAX_BPM).contains(&bpm) {
            continue;
        }
        let s = prior(bpm) * comb_score(&ac, frame_rate, bpm);
        if s > fine.1 {
            fine = (bpm, s);
        }
    }
    (fine.0 * 100.0).round() / 100.0
}
