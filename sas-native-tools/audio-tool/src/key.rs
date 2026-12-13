//! Key and mode estimation for `detect-key`.
//!
//! Method (published sources):
//! - Chromagram: magnitude spectra of a mono mixdown (~186 ms Hann frames, 50 % overlap), each
//!   bin between 80 Hz and 5 kHz added to the pitch class of its nearest equal-tempered semitone
//!   (A4 = 440 Hz), summed over the file (Fujishima, "Realtime Chord Recognition of Musical
//!   Sound", ICMC 1999).
//! - Key: the Krumhansl-Schmuckler algorithm (Krumhansl, "Cognitive Foundations of Musical
//!   Pitch", 1990, ch. 4): the Pearson correlation of the chroma vector with the 24 rotations of
//!   the Krumhansl-Kessler (1982) major and minor key profiles; the best correlation is the key
//!   and its value is `confidence` (in [-1, 1]; the app treats < ~0.4 as unknown).
//!
//! Silent input has no chroma; it reports C major with confidence 0.

use crate::spectrum::Stft;

/// Krumhansl-Kessler (1982) probe-tone profile for major keys, tonic first.
pub const MAJOR_PROFILE: [f64; 12] = [
    6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88,
];
/// Krumhansl-Kessler (1982) probe-tone profile for minor keys, tonic first.
pub const MINOR_PROFILE: [f64; 12] = [
    6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17,
];
/// Pitch-class names, sharp spelling, C = 0.
pub const PITCH_NAMES: [&str; 12] = [
    "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
];

/// A key estimate.
#[derive(Debug, Clone, PartialEq)]
pub struct KeyEstimate {
    /// Tonic, e.g. "C", "F#".
    pub key: &'static str,
    /// "major" or "minor".
    pub mode: &'static str,
    /// Pearson correlation with the best profile.
    pub confidence: f64,
}

impl KeyEstimate {
    /// Display label, e.g. "F# minor".
    pub fn label(&self) -> String {
        format!("{} {}", self.key, self.mode)
    }
}

/// Streaming chroma accumulator: feed mono samples, then [`Chroma::finish`] for the summed
/// 12-bin chroma vector. Holds one STFT frame, whatever the file's length.
pub struct Chroma {
    stft: Stft,
    bin_hz: f64,
    out: [f64; 12],
}

impl Chroma {
    /// An accumulator for audio at `rate` Hz.
    pub fn new(rate: u32) -> Self {
        let rate = f64::from(rate);
        let n = ((rate * 0.186).round() as usize).next_power_of_two();
        Self {
            stft: Stft::new(n, n / 2),
            bin_hz: rate / n as f64,
            out: [0.0; 12],
        }
    }

    fn frame(out: &mut [f64; 12], bin_hz: f64, frame: &[f32]) {
        for (bin, &mag) in frame.iter().enumerate().skip(1) {
            let f = bin as f64 * bin_hz;
            if !(80.0..=5000.0).contains(&f) {
                continue;
            }
            let midi = 69.0 + 12.0 * (f / 440.0).log2();
            let pc = (midi.round() as i64).rem_euclid(12) as usize;
            out[pc] += f64::from(mag);
        }
    }

    /// Add one mono sample.
    pub fn push(&mut self, s: f32) {
        let Self { stft, bin_hz, out } = self;
        let hz = *bin_hz;
        stft.push(s, &mut |m: &[f32]| Self::frame(out, hz, m));
    }

    /// The summed chroma vector.
    pub fn finish(self) -> [f64; 12] {
        let Self {
            stft,
            bin_hz,
            mut out,
        } = self;
        stft.finish(&mut |m: &[f32]| Self::frame(&mut out, bin_hz, m));
        out
    }
}

fn pearson(a: &[f64; 12], b: &[f64; 12]) -> f64 {
    let ma = a.iter().sum::<f64>() / 12.0;
    let mb = b.iter().sum::<f64>() / 12.0;
    let (mut num, mut da, mut db) = (0.0, 0.0, 0.0);
    for i in 0..12 {
        num += (a[i] - ma) * (b[i] - mb);
        da += (a[i] - ma).powi(2);
        db += (b[i] - mb).powi(2);
    }
    if da <= 0.0 || db <= 0.0 {
        0.0
    } else {
        num / (da * db).sqrt()
    }
}

/// Krumhansl-Schmuckler estimate from a chroma vector.
pub fn estimate_from_chroma(c: &[f64; 12]) -> KeyEstimate {
    let mut best = KeyEstimate {
        key: PITCH_NAMES[0],
        mode: "major",
        confidence: 0.0,
    };
    if c.iter().all(|&v| v <= 0.0) {
        return best;
    }
    let mut best_r = f64::MIN;
    for tonic in 0..12 {
        for (mode, profile) in [("major", &MAJOR_PROFILE), ("minor", &MINOR_PROFILE)] {
            let mut rotated = [0.0f64; 12];
            for (i, r) in rotated.iter_mut().enumerate() {
                *r = profile[(i + 12 - tonic) % 12];
            }
            let r = pearson(c, &rotated);
            if r > best_r {
                best_r = r;
                best = KeyEstimate {
                    key: PITCH_NAMES[tonic],
                    mode,
                    confidence: r,
                };
            }
        }
    }
    best
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn profiles_pick_their_own_rotation() {
        let mut c = [0.0; 12];
        for (i, v) in c.iter_mut().enumerate() {
            *v = MINOR_PROFILE[(i + 12 - 9) % 12];
        }
        let k = estimate_from_chroma(&c);
        assert_eq!((k.key, k.mode), ("A", "minor"));
        assert!((k.confidence - 1.0).abs() < 1e-12);
        assert_eq!(k.label(), "A minor");
    }

    #[test]
    fn empty_chroma_is_c_major_zero_confidence() {
        let k = estimate_from_chroma(&[0.0; 12]);
        assert_eq!((k.key, k.mode, k.confidence), ("C", "major", 0.0));
    }
}
