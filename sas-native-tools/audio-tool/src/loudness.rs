//! Loudness metering.
//!
//! - Integrated loudness: ITU-R BS.1770-4 (10/2015), "Algorithms to measure audio programme
//!   loudness and true-peak audio level", sections 2.1-2.8: K-weighting (a high-shelf
//!   pre-filter and an RLB high-pass), mean square per channel over 400 ms blocks with 75 %
//!   overlap, channel weights (1.0 for L/R/C, 1.41 for surrounds, LFE excluded), an absolute gate
//!   at -70 LKFS and a relative gate 10 LU below the absolute-gated loudness. EBU R128 (2020)
//!   adopts the same measure as LUFS.
//! - K-weighting at any sample rate: the bilinear-transform form of the two BS.1770 filters
//!   (shelf f0 = 1681.97 Hz, gain 4.0 dB, Q = 0.7072; high-pass f0 = 38.14 Hz, Q = 0.5003), which
//!   reproduces the 48 kHz coefficient tables of BS.1770-4 Table 1 and Table 2 (checked in a test).
//! - True peak: BS.1770-4 Annex 2, 4x oversampling with an interpolating low-pass filter, the
//!   absolute maximum of the oversampled signal. The filter here is a 64-tap (16 per phase)
//!   Hann-windowed sinc with its cut-off at the original Nyquist frequency.
//! - Loudness range: EBU Tech 3342 (2016), "Loudness Range: A measure to supplement EBU R 128
//!   loudness normalization": short-term loudness (3 s windows, here every 100 ms), an absolute
//!   gate at -70 LUFS, a relative gate 20 LU below the energy mean of the absolute-gated windows,
//!   and LRA = the 95th minus the 10th percentile of the remaining short-term values.
//!
//! Non-finite results (silence, nothing above the gate, LRA on less than 3 s) are `None`, which
//! the CLI prints as JSON `null`; the app relies on that and never reads them as 0.

/// Results of [`Meter::finish`].
#[derive(Debug, Clone, PartialEq)]
pub struct Loudness {
    /// Integrated loudness, LUFS; `None` = silent or below the absolute gate.
    pub lufs: Option<f64>,
    /// Sample peak, dBFS; `None` = digital silence.
    pub peak_db: Option<f64>,
    /// Sample peak, linear (0 for silence).
    pub peak_linear: f64,
    /// 4x-oversampled true peak, dBTP; `None` = digital silence.
    pub true_peak_dbtp: Option<f64>,
    /// True peak, linear (0 for silence).
    pub true_peak_linear: f64,
    /// Loudness range, LU; `None` under 3 s or when no window passes the gates.
    pub lra: Option<f64>,
    /// Peak-to-loudness ratio (true peak minus integrated loudness), dB.
    pub plr_db: Option<f64>,
    /// Ungated loudness of the whole input (channel-weighted K-weighted mean square), LUFS;
    /// `None` for silence. For inputs too short for one 400 ms block (`master` SHORT_INPUT).
    pub ungated_lufs: Option<f64>,
}

/// Biquad coefficients, normalised so a0 = 1.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Biquad {
    pub b: [f64; 3],
    pub a: [f64; 2],
}

/// The two K-weighting stages (shelf, then high-pass) for `rate` Hz.
pub fn k_weighting(rate: f64) -> (Biquad, Biquad) {
    // Stage 1: the high-shelf pre-filter modelling the head as a rigid sphere.
    let f0 = 1_681.974_450_955_533;
    let gain_db = 3.999_843_853_973_347;
    let q = 0.707_175_236_955_419_6;
    let k = (std::f64::consts::PI * f0 / rate).tan();
    let vh = 10f64.powf(gain_db / 20.0);
    let vb = vh.powf(0.499_666_774_154_541_6);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad {
        b: [
            (vh + vb * k / q + k * k) / a0,
            2.0 * (k * k - vh) / a0,
            (vh - vb * k / q + k * k) / a0,
        ],
        a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    };
    // Stage 2: the RLB high-pass. Its numerator is [1, -2, 1] in BS.1770-4 Table 2.
    let f0 = 38.135_470_876_024_44;
    let q = 0.500_327_037_323_877_3;
    let k = (std::f64::consts::PI * f0 / rate).tan();
    let a0 = 1.0 + k / q + k * k;
    let highpass = Biquad {
        b: [1.0, -2.0, 1.0],
        a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    };
    (shelf, highpass)
}

/// BS.1770-4 channel weight for channel `index` of `count`: a 5.1 layout (L R C LFE Ls Rs) drops
/// the LFE and weights the surrounds by 1.41; every other layout weights each channel 1.0.
fn channel_weight(index: usize, count: usize) -> f64 {
    if count == 6 {
        match index {
            3 => 0.0,
            4 | 5 => 1.41,
            _ => 1.0,
        }
    } else {
        1.0
    }
}

fn to_lufs(weighted_mean_square: f64) -> f64 {
    -0.691 + 10.0 * weighted_mean_square.log10()
}

/// BS.1770-4 gated integrated loudness from 400 ms block powers.
fn integrated(blocks: &[f64]) -> Option<f64> {
    let abs_gated: Vec<f64> = blocks
        .iter()
        .copied()
        .filter(|&p| p > 0.0 && to_lufs(p) > -70.0)
        .collect();
    if abs_gated.is_empty() {
        return None;
    }
    let relative = to_lufs(abs_gated.iter().sum::<f64>() / abs_gated.len() as f64) - 10.0;
    let rel_gated: Vec<f64> = abs_gated
        .into_iter()
        .filter(|&p| to_lufs(p) > relative)
        .collect();
    if rel_gated.is_empty() {
        return None;
    }
    Some(to_lufs(
        rel_gated.iter().sum::<f64>() / rel_gated.len() as f64,
    ))
}

/// Linear-interpolated percentile `p` (0..=1) of sorted values.
fn percentile(sorted: &[f64], p: f64) -> f64 {
    let pos = p * (sorted.len() - 1) as f64;
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo as f64)
}

/// EBU Tech 3342 loudness range from 3 s short-term window powers.
fn loudness_range(short_term: &[f64]) -> Option<f64> {
    let abs_gated: Vec<f64> = short_term
        .iter()
        .copied()
        .filter(|&p| p > 0.0 && to_lufs(p) > -70.0)
        .collect();
    if abs_gated.is_empty() {
        return None;
    }
    let relative = to_lufs(abs_gated.iter().sum::<f64>() / abs_gated.len() as f64) - 20.0;
    let mut kept: Vec<f64> = abs_gated
        .into_iter()
        .map(to_lufs)
        .filter(|&l| l > relative)
        .collect();
    if kept.is_empty() {
        return None;
    }
    kept.sort_by(f64::total_cmp);
    Some(percentile(&kept, 0.95) - percentile(&kept, 0.10))
}

/// Taps per polyphase branch of the true-peak interpolator.
pub(crate) const TP_TAPS_PER_PHASE: usize = 16;
pub(crate) const TP_FACTOR: usize = 4;

/// Polyphase branches of the 4x interpolating filter: `phases[p][t]` weights input sample
/// `n - t + TP_TAPS_PER_PHASE / 2` for output position `n + p / 4`.
pub(crate) fn true_peak_phases() -> Vec<Vec<f64>> {
    let total = TP_TAPS_PER_PHASE * TP_FACTOR;
    let centre = total as f64 / 2.0;
    let mut phases = vec![vec![0.0; TP_TAPS_PER_PHASE]; TP_FACTOR];
    let half = (TP_TAPS_PER_PHASE / 2) as f64;
    for i in 0..total {
        let x = (i as f64 - centre) / TP_FACTOR as f64;
        let sinc = if x == 0.0 {
            1.0
        } else {
            (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x)
        };
        // Hann window centred on the sinc, zero at +-half input samples.
        let w = 0.5 + 0.5 * (std::f64::consts::PI * x / half).cos();
        phases[i % TP_FACTOR][i / TP_FACTOR] = sinc * w;
    }
    // Phase 0 is the identity (the sinc is zero at every other integer); force it exactly so the
    // true peak is never below the sample peak.
    for (t, v) in phases[0].iter_mut().enumerate() {
        *v = if t == TP_TAPS_PER_PHASE / 2 { 1.0 } else { 0.0 };
    }
    phases
}

fn db(linear: f64) -> Option<f64> {
    (linear > 0.0).then(|| 20.0 * linear.log10())
}

/// Running sums of squares at the window edges, for windows of `len` frames every `step`.
struct Windows {
    len: usize,
    /// Per window, the per-channel running sums at its end (`start + len`).
    ends: Vec<f64>,
}

/// Streaming state of one channel's true-peak interpolator: the last taps' worth of input.
struct TpChannel {
    hist: [f32; TP_TAPS_PER_PHASE],
}

/// A streaming loudness meter: frames go in one at a time ([`Meter::push`]), the results come out
/// of [`Meter::finish`]. Holds a few values per channel plus one running sum per window edge
/// (one per 100 ms), whatever the file's length.
pub struct Meter {
    rate: f64,
    nch: usize,
    stages: [Biquad; 2],
    /// Direct form II transposed state per channel per stage.
    state: Vec<[[f64; 2]; 2]>,
    /// Running sum of squares of the K-weighted signal, per channel.
    acc: Vec<f64>,
    frames: usize,
    step: usize,
    /// Per window start (`k * step`), the per-channel running sums there.
    starts: Vec<f64>,
    block: Windows,
    short: Windows,
    peak: f64,
    phases: Vec<Vec<f64>>,
    tp: Vec<TpChannel>,
    true_peak: f64,
    /// False for [`Meter::loudness_only`]: no true peak (the true peak is then 0).
    true_peak_on: bool,
}

impl Meter {
    /// A meter for `channels` channels at `rate` Hz.
    pub fn new(rate: u32, channels: usize) -> Self {
        let rate = f64::from(rate);
        let (shelf, hp) = k_weighting(rate);
        Self {
            rate,
            nch: channels,
            stages: [shelf, hp],
            state: vec![[[0.0; 2]; 2]; channels],
            acc: vec![0.0; channels],
            frames: 0,
            step: (0.1 * rate).round() as usize,
            starts: Vec::new(),
            block: Windows {
                len: (0.4 * rate).round() as usize,
                ends: Vec::new(),
            },
            short: Windows {
                len: (3.0 * rate).round() as usize,
                ends: Vec::new(),
            },
            peak: 0.0,
            phases: true_peak_phases(),
            tp: (0..channels)
                .map(|_| TpChannel {
                    hist: [0.0; TP_TAPS_PER_PHASE],
                })
                .collect(),
            true_peak: 0.0,
            true_peak_on: true,
        }
    }

    /// A meter that skips the true-peak interpolator (integrated loudness, LRA and sample peak
    /// only): `master`'s gain search, where only the loudness is read.
    pub fn loudness_only(rate: u32, channels: usize) -> Self {
        Self {
            true_peak_on: false,
            ..Self::new(rate, channels)
        }
    }

    /// Record the running sums where a window starts or ends at frame index `idx`.
    fn checkpoint(&mut self, idx: usize) {
        if self.step == 0 {
            return;
        }
        if idx.is_multiple_of(self.step) {
            self.starts.extend_from_slice(&self.acc);
        }
        for w in [&mut self.block, &mut self.short] {
            if w.len > 0 && idx >= w.len && (idx - w.len).is_multiple_of(self.step) {
                w.ends.extend_from_slice(&self.acc);
            }
        }
    }

    /// The largest interpolated magnitude at output position `i` (its four phases), from the
    /// channel's history ring; input indexes at or past `n` (not yet seen, or past the end) and
    /// below 0 are skipped, as outside the signal.
    fn tp_at(phases: &[Vec<f64>], hist: &[f32; TP_TAPS_PER_PHASE], i: usize, n: usize) -> f64 {
        let half = TP_TAPS_PER_PHASE / 2;
        let mut peak = 0.0f64;
        for ph in phases {
            let mut acc = 0.0f64;
            for (t, c) in ph.iter().enumerate() {
                let idx = i as isize + half as isize - t as isize;
                if (0..n as isize).contains(&idx) {
                    acc += c * f64::from(hist[idx as usize % TP_TAPS_PER_PHASE]);
                }
            }
            peak = peak.max(acc.abs());
        }
        peak
    }

    /// Add one frame (one sample per channel).
    pub fn push(&mut self, frame: &[f32]) {
        let j = self.frames;
        self.checkpoint(j);
        let half = TP_TAPS_PER_PHASE / 2;
        for (c, &x) in frame.iter().enumerate().take(self.nch) {
            // K-weighting, direct form II transposed, stage by stage.
            let mut v = f64::from(x);
            for (st, z) in self.stages.iter().zip(self.state[c].iter_mut()) {
                let out = st.b[0] * v + z[0];
                z[0] = st.b[1] * v - st.a[0] * out + z[1];
                z[1] = st.b[2] * v - st.a[1] * out;
                v = out;
            }
            self.acc[c] += v * v;
            self.peak = self.peak.max(f64::from(x).abs());
            if !self.true_peak_on {
                continue;
            }
            let tp = &mut self.tp[c];
            tp.hist[j % TP_TAPS_PER_PHASE] = x;
            if j >= half {
                // Output position j - half needs input up to j: all seen.
                let p = Self::tp_at(&self.phases, &tp.hist, j - half, j + 1);
                self.true_peak = self.true_peak.max(p);
            }
        }
        self.frames += 1;
    }

    fn powers(&self, w: &Windows) -> Vec<f64> {
        let nch = self.nch;
        let count = w.ends.len() / nch.max(1);
        (0..count)
            .map(|k| {
                let mut sum = 0.0;
                for i in 0..nch {
                    let ms = (w.ends[k * nch + i] - self.starts[k * nch + i]) / w.len as f64;
                    sum += channel_weight(i, nch) * ms;
                }
                sum
            })
            .collect()
    }

    /// End of input: the last window edge and the true peak of the last positions.
    fn end(&mut self) {
        let n = self.frames;
        self.checkpoint(n);
        // The last positions' true peak, now that the end is known.
        let half = TP_TAPS_PER_PHASE / 2;
        let channels = if self.true_peak_on { self.nch } else { 0 };
        for c in 0..channels {
            for i in n.saturating_sub(half)..n {
                let p = Self::tp_at(&self.phases, &self.tp[c].hist, i, n);
                self.true_peak = self.true_peak.max(p);
            }
        }
    }

    /// End of input: integrated loudness, sample and true peak and loudness range.
    pub fn finish(mut self) -> Loudness {
        self.end();
        let n = self.frames;
        let lufs = integrated(&self.powers(&self.block));
        let duration = n as f64 / self.rate;
        let lra = if duration < 3.0 {
            None
        } else {
            loudness_range(&self.powers(&self.short))
        };
        let ungated = (0..self.nch)
            .map(|i| channel_weight(i, self.nch) * self.acc[i] / n.max(1) as f64)
            .sum::<f64>();
        let ungated_lufs = (n > 0 && ungated > 0.0).then(|| to_lufs(ungated));
        let peak_linear = self.peak;
        let true_peak_linear = if peak_linear > 0.0 {
            self.true_peak.max(peak_linear)
        } else {
            0.0
        };
        let true_peak_dbtp = db(true_peak_linear);
        let plr_db = match (true_peak_dbtp, lufs) {
            (Some(tp), Some(l)) => Some(tp - l),
            _ => None,
        };
        Loudness {
            lufs,
            peak_db: db(peak_linear),
            peak_linear,
            true_peak_dbtp,
            true_peak_linear,
            lra,
            plr_db,
            ungated_lufs,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// BS.1770-4 Table 1 and Table 2 (48 kHz).
    #[test]
    fn k_weighting_matches_the_published_48k_tables() {
        let (shelf, hp) = k_weighting(48_000.0);
        let close = |a: f64, b: f64| (a - b).abs() < 1e-8;
        assert!(close(shelf.b[0], 1.535_124_859_586_97));
        assert!(close(shelf.b[1], -2.691_696_189_406_38));
        assert!(close(shelf.b[2], 1.198_392_810_852_85));
        assert!(close(shelf.a[0], -1.690_659_293_182_41));
        assert!(close(shelf.a[1], 0.732_480_774_215_85));
        assert!(close(hp.a[0], -1.990_047_454_833_98));
        assert!(close(hp.a[1], 0.990_072_250_366_21));
    }

    fn run(rate: u32, channels: &[Vec<f32>]) -> Meter {
        let mut m = Meter::new(rate, channels.len());
        for i in 0..channels[0].len() {
            let frame: Vec<f32> = channels.iter().map(|c| c[i]).collect();
            m.push(&frame);
        }
        m
    }

    #[test]
    fn every_window_that_fits_is_measured_including_the_last() {
        // 1000 Hz (window geometry only; the filters are meaningless there): block 400, step 100,
        // short 3000 frames. 3600 frames hold exactly 33 blocks
        // (the last ending on the final frame) and 7 short-term windows.
        let x: Vec<f32> = (0..3600)
            .map(|i| ((i * 13 % 29) as f32 / 29.0) - 0.5)
            .collect();
        let mut m = run(1000, &[x.clone(), x]);
        m.end();
        let blocks = m.powers(&m.block);
        assert_eq!(blocks.len(), 33);
        assert_eq!(m.powers(&m.short).len(), 7);
    }

    #[test]
    fn true_peak_sees_the_last_samples() {
        // Two equal samples at the very end: the inter-sample peak between them is above them,
        // and only the end-of-input flush computes those output positions.
        let mut x = vec![0.0f32; 4800];
        x[4798] = 0.5;
        x[4799] = 0.5;
        let l = run(48_000, &[x]).finish();
        assert_eq!(l.peak_linear, 0.5);
        assert!(l.true_peak_linear > 0.55, "{}", l.true_peak_linear);
    }

    #[test]
    fn percentile_interpolates() {
        let v = [0.0, 10.0];
        assert!((percentile(&v, 0.95) - 9.5).abs() < 1e-12);
        assert!((percentile(&v, 0.10) - 1.0).abs() < 1e-12);
    }
}
