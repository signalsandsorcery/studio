//! Onset detection for `onset`.
//!
//! Method (published sources):
//! 1. Onset-detection function: the spectral-flux envelope shared with tempo estimation
//!    ([`crate::tempo::OnsetEnvelope`]; Bello et al., "A Tutorial on Onset Detection in Music
//!    Signals", IEEE TSAP 13(5), 2005, section III-B).
//! 2. Peak picking: Dixon, "Onset Detection Revisited", DAFx 2006, section 2.6. The function is
//!    normalised to mean 0 and standard deviation 1 over the file; frame `n` is an onset when
//!    (a) it is the maximum of frames `n - w ..= n + w`, and (b) it exceeds the mean of frames
//!    `n - m*w ..= n + w` by at least `delta`. Here `w` = 3 frames (~15 ms), `m` = 3 and
//!    `delta` = [`THRESHOLD`]. Dixon's third (exponential-decay) condition is replaced by a fixed
//!    minimum spacing, [`MIN_INTERVAL_MS`]: of two onsets closer than that, the stronger is kept.
//!
//! Timestamps are the attack times this detector locates ([`report_time`]), with no offset: the
//! app reads them as they are (`onset-audio.ts`). The strength of an onset is its normalised
//! detection-function value.

/// Peak-picking threshold `delta`, in standard deviations of the detection function; reported
/// in the reply's `threshold` field (the app's default reading is 1.5).
pub const THRESHOLD: f64 = 1.5;
/// Minimum spacing of two onsets in milliseconds; reported as `min_interval_ms` (app default 30).
pub const MIN_INTERVAL_MS: f64 = 30.0;
/// Half-width `w` of the local-maximum window, in envelope frames.
const W: usize = 3;
/// Multiplier `m` of the window before the frame for the local mean.
const M: usize = 3;

/// One detected onset.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Onset {
    /// Envelope frame index of the peak.
    pub frame: usize,
    /// Normalised detection-function value at the peak.
    pub strength: f64,
}

/// Dixon (2006) peak picking on the envelope `env` (frame rate `frame_rate` Hz).
pub fn pick_peaks(env: &[f64], frame_rate: f64) -> Vec<Onset> {
    let len = env.len();
    if len == 0 {
        return Vec::new();
    }
    let mean = env.iter().sum::<f64>() / len as f64;
    let var = env.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / len as f64;
    let sd = var.sqrt();
    // A flat function (silence, a steady tone) has no onsets.
    if sd.is_nan() || sd <= 1e-12 {
        return Vec::new();
    }
    let z: Vec<f64> = env.iter().map(|v| (v - mean) / sd).collect();
    let mut prefix = vec![0.0f64; len + 1];
    for (i, v) in z.iter().enumerate() {
        prefix[i + 1] = prefix[i] + v;
    }
    let min_gap = MIN_INTERVAL_MS / 1000.0 * frame_rate;
    let mut out: Vec<Onset> = Vec::new();
    for n in 0..len {
        let lo = n.saturating_sub(W);
        let hi = (n + W).min(len - 1);
        if z[lo..=hi].iter().any(|&v| v > z[n]) {
            continue;
        }
        let mlo = n.saturating_sub(M * W);
        let local_mean = (prefix[hi + 1] - prefix[mlo]) / (hi + 1 - mlo) as f64;
        if z[n] < local_mean + THRESHOLD {
            continue;
        }
        let cand = Onset {
            frame: n,
            strength: z[n],
        };
        match out.last_mut() {
            Some(last) if ((n - last.frame) as f64) < min_gap => {
                if cand.strength > last.strength {
                    *last = cand;
                }
            }
            _ => out.push(cand),
        }
    }
    out
}

/// The attack, in samples from the file's start, of an onset at envelope frame `frame`.
///
/// The attack is placed 3/4 of the way into the peak frame: an attack enters a frame from its
/// end, and the flux of a Hann-windowed frame rises fastest while the attack crosses the
/// window's rising half, whose steepest point is at 3/4 of the frame from its start.
pub fn attack_sample(frame: usize, hop: usize, frame_len: usize) -> f64 {
    frame as f64 * hop as f64 + frame_len as f64 * 0.75
}

/// The time in seconds reported for an onset at envelope frame `frame`: its attack
/// ([`attack_sample`]), with no offset.
pub fn report_time(frame: usize, hop: usize, frame_len: usize, rate: u32) -> f64 {
    attack_sample(frame, hop, frame_len) / f64::from(rate)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flat_function_has_no_onsets() {
        assert!(pick_peaks(&[], 200.0).is_empty());
        assert!(pick_peaks(&[0.0; 500], 200.0).is_empty());
        assert!(pick_peaks(&[0.7; 500], 200.0).is_empty());
    }

    #[test]
    fn isolated_spikes_are_found_and_close_ones_merge() {
        let mut env = vec![0.0; 1000];
        env[100] = 1.0;
        env[400] = 1.0;
        // 4 frames (20 ms at 200 Hz) after 400: inside the 30 ms minimum spacing, weaker.
        env[404] = 0.8;
        let got: Vec<usize> = pick_peaks(&env, 200.0).iter().map(|o| o.frame).collect();
        assert_eq!(got, vec![100, 400]);
    }

    #[test]
    fn report_time_is_the_attack_with_no_offset() {
        // Frame 0: the attack 3/4 into the first frame, not shifted to (or clamped at) 0.
        assert_eq!(report_time(0, 220, 1024, 44_100), 768.0 / 44_100.0);
        let t = report_time(1000, 240, 2048, 48_000);
        assert!((t - (240_000.0 + 1536.0) / 48_000.0).abs() < 1e-12);
    }
}
