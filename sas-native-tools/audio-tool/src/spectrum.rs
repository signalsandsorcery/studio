//! Short-time magnitude spectra shared by the tempo, onset and key estimators.

use std::sync::Arc;

use rustfft::num_complex::Complex;
use rustfft::{Fft, FftPlanner};

/// Periodic Hann window of length `n`.
pub fn hann(n: usize) -> Vec<f32> {
    (0..n)
        .map(|i| {
            let x = std::f64::consts::PI * 2.0 * i as f64 / n as f64;
            (0.5 - 0.5 * x.cos()) as f32
        })
        .collect()
}

/// A streaming STFT: samples go in one at a time, the magnitude spectrum (bins 0..=n/2) of each
/// Hann-windowed frame of length `n` (a power of two) comes out every `hop` samples. Frames start
/// at sample 0; [`Stft::finish`] emits the frames that start before the end of the signal,
/// zero-padded. Holds only one frame of samples, whatever the signal's length.
pub struct Stft {
    n: usize,
    hop: usize,
    window: Vec<f32>,
    fft: Arc<dyn Fft<f32>>,
    /// Samples from the current frame's start on (at most `n`).
    pending: Vec<f32>,
    buf: Vec<Complex<f32>>,
    mags: Vec<f32>,
    /// Samples still to discard before the next frame starts (only when `hop > n`).
    skip: usize,
}

impl Stft {
    /// A new STFT; `n` and `hop` must be non-zero.
    pub fn new(n: usize, hop: usize) -> Self {
        assert!(n > 0 && hop > 0, "STFT frame and hop must be non-zero");
        Self {
            n,
            hop,
            window: hann(n),
            fft: FftPlanner::<f32>::new().plan_fft_forward(n),
            pending: Vec::with_capacity(n),
            buf: vec![Complex::new(0.0f32, 0.0); n],
            mags: vec![0.0; n / 2 + 1],
            skip: 0,
        }
    }

    fn emit(&mut self, on_frame: &mut impl FnMut(&[f32])) {
        for (i, b) in self.buf.iter_mut().enumerate() {
            let s = self.pending.get(i).copied().unwrap_or(0.0);
            *b = Complex::new(s * self.window[i], 0.0);
        }
        self.fft.process(&mut self.buf);
        for (m, c) in self.mags.iter_mut().zip(&self.buf[..=self.n / 2]) {
            *m = c.norm();
        }
        on_frame(&self.mags);
        let drop = self.hop.min(self.pending.len());
        self.pending.drain(..drop);
    }

    /// Add one sample; calls `on_frame` for every frame it completes.
    pub fn push(&mut self, s: f32, on_frame: &mut impl FnMut(&[f32])) {
        if self.skip > 0 {
            self.skip -= 1;
            return;
        }
        self.pending.push(s);
        if self.pending.len() == self.n {
            self.emit(on_frame);
            // With hop > n the next frame starts past samples not yet seen.
            self.skip = self.hop.saturating_sub(self.n);
        }
    }

    /// End of signal: emit the remaining (zero-padded) frames that start before it.
    pub fn finish(mut self, on_frame: &mut impl FnMut(&[f32])) {
        while !self.pending.is_empty() {
            self.emit(on_frame);
        }
    }
}

/// Magnitude spectra (bins 0..=n/2) of Hann-windowed frames of `signal`, frame length `n`
/// (a power of two), hop `hop`. Frames start at 0 and the last partial frame is zero-padded.
pub fn stft_magnitudes(signal: &[f32], n: usize, hop: usize) -> Vec<Vec<f32>> {
    if signal.is_empty() || n == 0 || hop == 0 {
        return Vec::new();
    }
    let mut frames = Vec::new();
    let mut on = |m: &[f32]| frames.push(m.to_vec());
    let mut stft = Stft::new(n, hop);
    for &s in signal {
        stft.push(s, &mut on);
    }
    stft.finish(&mut on);
    frames
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The frames a whole-signal STFT takes: starts 0, hop, 2*hop... below the length,
    /// zero-padded past the end.
    fn reference(signal: &[f32], n: usize, hop: usize) -> Vec<Vec<f32>> {
        let window = hann(n);
        let fft = FftPlanner::<f32>::new().plan_fft_forward(n);
        let mut out = Vec::new();
        let mut start = 0;
        while start < signal.len() {
            let mut buf: Vec<Complex<f32>> = (0..n)
                .map(|i| {
                    Complex::new(
                        signal.get(start + i).copied().unwrap_or(0.0) * window[i],
                        0.0,
                    )
                })
                .collect();
            fft.process(&mut buf);
            out.push(buf[..=n / 2].iter().map(|c| c.norm()).collect());
            start += hop;
        }
        out
    }

    #[test]
    fn streaming_frames_equal_whole_signal_frames() {
        let signal: Vec<f32> = (0..1000)
            .map(|i| ((i * 37 % 101) as f32 / 50.0) - 1.0)
            .collect();
        // hop < n, hop == n, hop > n (the skip path), lengths that do and do not divide.
        for (n, hop, len) in [
            (64, 16, 1000),
            (64, 64, 1000),
            (32, 50, 1000),
            (64, 16, 7),
            (32, 50, 990),
        ] {
            let s = &signal[..len];
            assert_eq!(
                stft_magnitudes(s, n, hop),
                reference(s, n, hop),
                "n {n} hop {hop} len {len}"
            );
        }
        assert!(stft_magnitudes(&[], 64, 16).is_empty());
    }
}
