//! `master`: bring a mix to a target integrated loudness under a true-peak ceiling and write it
//! at a delivery bit depth (census §3.13).
//!
//! Method:
//! - Loudness and its range: ITU-R BS.1770-4 integrated loudness and EBU Tech 3342 LRA, from
//!   [`crate::loudness::Meter`]. True peak: BS.1770-4 Annex 2, 4x oversampling, the same
//!   interpolator the meter uses.
//! - Gain then a look-ahead true-peak limiter. For every input position `n` the detector takes the
//!   largest magnitude of the 4x-interpolated, gained signal at `n, n + 1/4, n + 2/4, n + 3/4`
//!   over all channels (linked), and the gain that position needs, `r[n] = min(1, ceiling / peak)`.
//!   With a look-ahead of `L` frames the output is the input delayed by `L` times
//!   `G[n] = mean(m[n - L ..= n])`, `m[k] = min(r[k - L ..= k])`: every term of that mean is at
//!   most `r[n - L]`, so the delayed sample is never above the ceiling, and the gain ramps down
//!   linearly over the look-ahead instead of stepping (the moving-minimum-then-moving-average
//!   limiter, Zölzer, "Digital Audio Signal Processing", 2nd ed., §7.2 on look-ahead peak
//!   limiting). Release: the gain recovers towards 1 with a one-pole time constant of
//!   [`RELEASE_MS`] and never rises above `G[n]`.
//! - The gain is searched: the first try is `target - input loudness`, then secant steps on the
//!   loudness of the limited output (each step one streamed pass, nothing written) until it is
//!   within [`SEARCH_TOLERANCE_LU`] or [`MAX_EVALUATIONS`] passes have run. The final pass writes
//!   the file and meters exactly the values written; if its true peak is over the ceiling (gain
//!   interpolation, quantization), the limiter's threshold is lowered by the overshoot and the
//!   final pass repeats, up to [`MAX_TRUE_PEAK_RETRIES`] times.
//! - Output 16/24-bit PCM with TPDF dither (two independent uniform values of one LSB each,
//!   summed; Wannamaker, Lipshitz & Vanderkooy, "A Theory of Nonsubtractive Dither", IEEE TSP
//!   48(2), 2000) from a seeded SplitMix64 generator (Steele, Lea & Flood, "Fast Splittable
//!   Pseudorandom Number Generators", OOPSLA 2014), so one seed gives one byte-identical file;
//!   or 32-bit float without dither. The input's sample rate and channel count are kept.
//!
//! Memory: every pass streams the input; the limiter holds `L` + 8 frames, the meter one running
//! sum per 100 ms per channel.

use std::collections::VecDeque;
use std::path::Path;
use std::time::Instant;

use serde::Serialize;

use crate::audio::{self, DecodeError};
use crate::loudness::{self, Loudness, Meter, TP_FACTOR, TP_TAPS_PER_PHASE};
use crate::wavout::{self, FloatWavSink, WavSink};

/// Limiter look-ahead, ms.
pub const LOOKAHEAD_MS: f64 = 5.0;
/// Limiter release time constant, ms.
pub const RELEASE_MS: f64 = 100.0;
/// Oversampling of the true-peak detector and meter.
pub const OVERSAMPLING: u32 = TP_FACTOR as u32;
/// The gain search stops this close to the target, LU.
pub const SEARCH_TOLERANCE_LU: f64 = 0.02;
/// Most limited passes the gain search runs.
pub const MAX_EVALUATIONS: u32 = 10;
/// Most repeats of the final pass to bring an over-ceiling true peak down.
pub const MAX_TRUE_PEAK_RETRIES: u32 = 3;
/// The search never boosts more than this past the first try (`target - input loudness`), dB:
/// beyond it the limiter, not the gain, sets the level.
pub const MAX_EXTRA_GAIN_DB: f64 = 24.0;
/// The limiter starts this far under the ceiling, dB (headroom for gain interpolation).
const INITIAL_MARGIN_DB: f64 = 0.02;
/// An input shorter than one 400 ms block is measured ungated (`SHORT_INPUT`).
const SHORT_INPUT_S: f64 = 0.4;
/// `TARGET_MISSED` when the output is further than this from the target, LU.
const TARGET_MISSED_LU: f64 = 0.2;
/// `HEAVY_LIMITING` when the peak gain reduction is over this, dB.
const HEAVY_LIMITING_DB: f64 = 6.0;

/// Output sample format.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutFormat {
    Pcm16,
    Pcm24,
    Float32,
}

impl OutFormat {
    pub fn bits(self) -> u32 {
        match self {
            OutFormat::Pcm16 => 16,
            OutFormat::Pcm24 => 24,
            OutFormat::Float32 => 32,
        }
    }
}

/// What `master` was asked for.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Settings {
    pub target_lufs: f64,
    pub ceiling_dbtp: f64,
    pub format: OutFormat,
    /// TPDF dither on (PCM only).
    pub dither: bool,
    pub seed: u64,
}

/// A failure, with its envelope code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MasterError {
    pub code: &'static str,
    pub message: String,
}

fn err(code: &'static str, message: impl Into<String>) -> MasterError {
    MasterError {
        code,
        message: message.into(),
    }
}

fn round_to(v: f64, places: i32) -> f64 {
    let m = 10f64.powi(places);
    (v * m).round() / m
}

fn db2(v: Option<f64>) -> Option<f64> {
    v.filter(|x| x.is_finite()).map(|x| round_to(x, 2))
}

/// One side (input or output) of the report.
#[derive(Debug, Clone, Serialize)]
pub struct Side {
    pub path: String,
    pub integrated_lufs: Option<f64>,
    pub lra: Option<f64>,
    pub true_peak_dbtp: Option<f64>,
    pub sample_peak_dbfs: Option<f64>,
    pub plr_db: Option<f64>,
    pub duration_s: f64,
    pub sample_rate: u32,
    pub channels: usize,
    pub bit_depth: u32,
    pub sample_format: &'static str,
}

/// What was done.
#[derive(Debug, Clone, Serialize)]
pub struct Applied {
    pub target_lufs: f64,
    pub ceiling_dbtp: f64,
    pub pre_gain_db: Option<f64>,
    pub iterations: u32,
    pub search_evaluations: u32,
    pub true_peak_retries: u32,
    pub trim_db: Option<f64>,
    pub max_gain_reduction_db: Option<f64>,
    pub mean_gain_reduction_db: Option<f64>,
    pub limiting_time_pct: Option<f64>,
    pub lookahead_ms: f64,
    pub hold_ms: f64,
    pub release_mode: &'static str,
    pub release_ms: f64,
    pub oversampling: u32,
    pub dither: &'static str,
    pub seed: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Warning {
    pub code: &'static str,
    pub message: String,
}

/// The stdout report.
#[derive(Debug, Clone, Serialize)]
pub struct Report {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub success: bool,
    pub elapsed_ms: u64,
    pub input: Side,
    pub output: Side,
    pub applied: Applied,
    pub warnings: Vec<Warning>,
}

/// Gain-reduction statistics of one limited pass.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LimiterStats {
    pub frames: usize,
    /// Smallest gain applied (1 = none).
    pub min_gain: f64,
    /// Sum over frames of the gain reduction in dB.
    pub sum_reduction_db: f64,
    /// Frames with any gain reduction (over 0.01 dB).
    pub limited_frames: usize,
}

const HALF: usize = TP_TAPS_PER_PHASE / 2;

/// Streaming look-ahead true-peak limiter (see the module notes).
pub struct Limiter {
    nch: usize,
    threshold: f64,
    phases: Vec<Vec<f64>>,
    /// Per channel, the last `TP_TAPS_PER_PHASE` input samples (ring).
    hist: Vec<[f32; TP_TAPS_PER_PHASE]>,
    /// Frames pushed (including the end-of-input zeros).
    pushed: usize,
    /// Real input frames; output stops there.
    real: usize,
    emitted: usize,
    la: usize,
    /// Delay line, interleaved, `HALF + la + 1` frames.
    delay: Vec<f32>,
    delay_frames: usize,
    /// Sliding minimum of `r` over `la + 1` positions: (position, value).
    minq: VecDeque<(usize, f64)>,
    /// The last `la + 1` values of `m`, and their sum.
    boxq: VecDeque<f64>,
    box_sum: f64,
    env: f64,
    release: f64,
    out: Vec<f32>,
    pub stats: LimiterStats,
}

impl Limiter {
    /// A limiter at `rate` Hz holding every true peak at or under `threshold` (linear).
    pub fn new(rate: u32, channels: usize, threshold: f64) -> Self {
        let rate = f64::from(rate);
        let la = ((LOOKAHEAD_MS / 1000.0) * rate).round().max(1.0) as usize;
        let delay_frames = HALF + la + 1;
        Self {
            nch: channels,
            threshold,
            phases: loudness::true_peak_phases(),
            hist: vec![[0.0; TP_TAPS_PER_PHASE]; channels],
            pushed: 0,
            real: 0,
            emitted: 0,
            la,
            delay: vec![0.0; delay_frames * channels],
            delay_frames,
            minq: VecDeque::new(),
            boxq: std::iter::repeat_n(1.0, la + 1).collect(),
            box_sum: (la + 1) as f64,
            env: 1.0,
            release: (-1.0 / (RELEASE_MS / 1000.0 * rate)).exp(),
            out: vec![0.0; channels],
            stats: LimiterStats {
                frames: 0,
                min_gain: 1.0,
                sum_reduction_db: 0.0,
                limited_frames: 0,
            },
        }
    }

    /// The largest 4x-interpolated magnitude over all channels at position `i` (its phases),
    /// with every input past `pushed` or below 0 taken as silent.
    fn detect(&self, i: usize) -> f64 {
        let mut peak = 0.0f64;
        for hist in &self.hist {
            for ph in &self.phases {
                let mut acc = 0.0f64;
                for (t, c) in ph.iter().enumerate() {
                    let idx = i as isize + HALF as isize - t as isize;
                    if (0..self.pushed as isize).contains(&idx) {
                        acc += c * f64::from(hist[idx as usize % TP_TAPS_PER_PHASE]);
                    }
                }
                peak = peak.max(acc.abs());
            }
        }
        peak
    }

    fn feed(&mut self, frame: &[f32], out: &mut impl FnMut(&[f32])) {
        let j = self.pushed;
        let slot = j % self.delay_frames;
        for c in 0..self.nch {
            let x = frame.get(c).copied().unwrap_or(0.0);
            self.hist[c][j % TP_TAPS_PER_PHASE] = x;
            self.delay[slot * self.nch + c] = x;
        }
        self.pushed += 1;
        if j < HALF {
            return;
        }
        let p = j - HALF;
        let peak = self.detect(p);
        let r = if peak > self.threshold {
            self.threshold / peak
        } else {
            1.0
        };
        while self.minq.back().is_some_and(|b| b.1 >= r) {
            self.minq.pop_back();
        }
        self.minq.push_back((p, r));
        while self.minq.front().is_some_and(|f| f.0 + self.la < p) {
            self.minq.pop_front();
        }
        // Positions before the start never entered the window: they need no reduction.
        let m = self.minq.front().expect("just pushed").1;
        self.box_sum += m - self.boxq.pop_front().expect("box is full");
        self.boxq.push_back(m);
        let g = self.box_sum / (self.la + 1) as f64;
        let recovered = 1.0 - (1.0 - self.env) * self.release;
        self.env = g.min(recovered);
        if p < self.la || self.emitted >= self.real {
            return;
        }
        // The frame at position p - la.
        let src = (p - self.la) % self.delay_frames;
        for c in 0..self.nch {
            self.out[c] = (f64::from(self.delay[src * self.nch + c]) * self.env) as f32;
        }
        let s = &mut self.stats;
        s.frames += 1;
        s.min_gain = s.min_gain.min(self.env);
        let red = -20.0 * self.env.log10();
        if red > 0.01 {
            s.limited_frames += 1;
            s.sum_reduction_db += red;
        }
        self.emitted += 1;
        out(&self.out);
    }

    /// Add one input frame; outputs come `la` frames later.
    pub fn push(&mut self, frame: &[f32], out: &mut impl FnMut(&[f32])) {
        self.real += 1;
        self.feed(frame, out);
    }

    /// End of input: flush the delayed frames (the output has as many frames as the input).
    pub fn finish(&mut self, out: &mut impl FnMut(&[f32])) {
        let zeros = vec![0.0f32; self.nch];
        while self.emitted < self.real {
            self.feed(&zeros, out);
        }
    }
}

/// Seeded SplitMix64 (also `vox`'s seeded randomness).
pub(crate) struct SplitMix64(pub(crate) u64);

impl SplitMix64 {
    pub(crate) fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Uniform in [0, 1).
    pub(crate) fn unit(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 * (1.0 / (1u64 << 53) as f64)
    }
}

/// Integer quantizer with optional TPDF dither.
struct Quantizer {
    scale: f64,
    lo: f64,
    hi: f64,
    rng: Option<SplitMix64>,
}

impl Quantizer {
    fn new(bits: u32, dither: bool, seed: u64) -> Self {
        let scale = (1u64 << (bits - 1)) as f64;
        Self {
            scale,
            lo: -scale,
            hi: scale - 1.0,
            rng: dither.then_some(SplitMix64(seed)),
        }
    }

    /// The integer code of `x` (full scale 1.0).
    fn code(&mut self, x: f32) -> i32 {
        let d = match self.rng.as_mut() {
            Some(r) => r.unit() + r.unit() - 1.0,
            None => 0.0,
        };
        (f64::from(x) * self.scale + d)
            .round()
            .clamp(self.lo, self.hi) as i32
    }
}

fn db_to_lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

fn decode_err(e: DecodeError) -> MasterError {
    err("AUDIO_FILE_ERROR", e.0)
}

/// One limited pass over `input` at `gain_db` with the limiter at `threshold_db`; each output
/// frame goes to `sink`.
fn limited_pass(
    input: &Path,
    gain_db: f64,
    threshold_db: f64,
    sink: &mut dyn FnMut(&[f32]),
) -> Result<LimiterStats, MasterError> {
    let gain = db_to_lin(gain_db);
    let thr = db_to_lin(threshold_db);
    let mut scratch: Vec<f32> = Vec::new();
    let (mut lim, _) = audio::decode(
        input,
        |sr, ch| Limiter::new(sr, ch, thr),
        |l, f| {
            scratch.clear();
            scratch.extend(f.iter().map(|s| (f64::from(*s) * gain) as f32));
            l.push(&scratch, &mut |o| sink(o));
        },
    )
    .map_err(decode_err)?;
    lim.finish(&mut |o| sink(o));
    Ok(lim.stats)
}

/// The loudness `master` steers by: integrated, or ungated for a short input.
fn steer_lufs(l: &Loudness, short: bool) -> Option<f64> {
    if short {
        l.ungated_lufs
    } else {
        l.lufs
    }
}

fn side(
    path: &str,
    l: &Loudness,
    short: bool,
    frames: usize,
    info: &audio::Info,
    bit_depth: u32,
    float: bool,
) -> Side {
    let (rate, channels) = (info.sample_rate, info.channels);
    let lufs = steer_lufs(l, short);
    let tp = l.true_peak_dbtp;
    Side {
        path: path.to_string(),
        integrated_lufs: db2(lufs),
        lra: db2(l.lra),
        true_peak_dbtp: db2(tp),
        sample_peak_dbfs: db2(l.peak_db),
        plr_db: db2(match (tp, lufs) {
            (Some(t), Some(v)) => Some(t - v),
            _ => None,
        }),
        duration_s: round_to(frames as f64 / f64::from(rate), 6),
        sample_rate: rate,
        channels,
        bit_depth,
        sample_format: if float { "float" } else { "pcm" },
    }
}

/// Run `master` from `input` to `output`.
pub fn master(input: &Path, output: &Path, s: &Settings) -> Result<Report, MasterError> {
    let started = Instant::now();
    // Pass 1: measure the input.
    let (meter, info) = audio::decode(input, Meter::new, |m, f| m.push(f)).map_err(decode_err)?;
    if info.frames == 0 {
        return Err(err(
            "EMPTY_INPUT",
            format!("{} has no audio frames", input.display()),
        ));
    }
    let header = audio::header(input).map_err(decode_err)?;
    let in_l = meter.finish();
    let short = info.duration_seconds() < SHORT_INPUT_S;
    let mut warnings = Vec::new();
    if short {
        warnings.push(Warning {
            code: "SHORT_INPUT",
            message: format!(
                "The input is {:.3} s, under one 400 ms block: loudness is measured ungated",
                info.duration_seconds()
            ),
        });
    }
    let Some(in_lufs) = steer_lufs(&in_l, short) else {
        return Err(err(
            "SILENT_INPUT",
            "The input is silent (no audio above the -70 LUFS gate)",
        ));
    };
    let input_side = side(
        &input.to_string_lossy(),
        &in_l,
        short,
        info.frames,
        &info,
        header.bits_per_sample,
        header.float,
    );

    // Gain search on the limited output.
    let pre_gain = s.target_lufs - in_lufs;
    let margin = INITIAL_MARGIN_DB;
    let measure = |g: f64, margin: f64| -> Result<f64, MasterError> {
        let mut m = Meter::loudness_only(info.sample_rate, info.channels);
        limited_pass(input, g, s.ceiling_dbtp - margin, &mut |o| m.push(o))?;
        steer_lufs(&m.finish(), short).ok_or_else(|| {
            err(
                "MASTER_ERROR",
                "The limited signal measured silent; nothing to steer by",
            )
        })
    };
    let (lo_gain, hi_gain) = (pre_gain - MAX_EXTRA_GAIN_DB, pre_gain + MAX_EXTRA_GAIN_DB);
    let mut evals: Vec<(f64, f64)> = Vec::new();
    let mut g = pre_gain;
    while (evals.len() as u32) < MAX_EVALUATIONS {
        let l = measure(g, margin)?;
        evals.push((g, l));
        let e = s.target_lufs - l;
        if e.abs() <= SEARCH_TOLERANCE_LU {
            break;
        }
        let next = match evals.len() {
            1 => g + e,
            n => {
                let (g0, l0) = evals[n - 2];
                let slope = if (g - g0).abs() > 1e-9 {
                    (l - l0) / (g - g0)
                } else {
                    1.0
                };
                // Under heavy limiting a dB of gain buys less than a LU; never step backwards.
                g + e / slope.clamp(0.05, 1.5)
            }
        }
        .clamp(lo_gain, hi_gain);
        if (next - g).abs() < 1e-6 {
            break;
        }
        g = next;
    }
    let search_evaluations = evals.len() as u32;
    let g = evals
        .iter()
        .min_by(|a, b| {
            (s.target_lufs - a.1)
                .abs()
                .total_cmp(&(s.target_lufs - b.1).abs())
        })
        .expect("at least one evaluation")
        .0;

    // Final pass: write, metering exactly what is written; repeat while over the ceiling.
    let ((out_l, stats, frames), retries, margin) = hold_ceiling(s.ceiling_dbtp, margin, |thr| {
        write_pass(input, output, g, thr, &info, s)
    })
    .inspect_err(|_| wavout::discard(output))?;
    if retries > 0 {
        warnings.push(Warning {
            code: "TRUE_PEAK_TRIM",
            message: format!(
                "The limiter threshold was lowered {:.2} dB under the ceiling to hold the true peak",
                margin
            ),
        });
    }
    let output_side = side(
        &output.to_string_lossy(),
        &out_l,
        short,
        frames,
        &info,
        s.format.bits(),
        s.format == OutFormat::Float32,
    );
    let max_gr = -20.0 * stats.min_gain.log10();
    if max_gr > HEAVY_LIMITING_DB {
        warnings.push(Warning {
            code: "HEAVY_LIMITING",
            message: format!("Peak gain reduction {max_gr:.1} dB (over {HEAVY_LIMITING_DB} dB)"),
        });
    }
    if let Some(out_lufs) = steer_lufs(&out_l, short) {
        if (out_lufs - s.target_lufs).abs() > TARGET_MISSED_LU {
            warnings.push(Warning {
                code: "TARGET_MISSED",
                message: format!(
                    "Output {out_lufs:.2} LUFS, target {} LUFS (the ceiling limits the level)",
                    s.target_lufs
                ),
            });
        }
    }
    let n = stats.frames.max(1) as f64;
    Ok(Report {
        kind: "master",
        success: true,
        elapsed_ms: started.elapsed().as_millis() as u64,
        input: input_side,
        output: output_side,
        applied: Applied {
            target_lufs: s.target_lufs,
            ceiling_dbtp: s.ceiling_dbtp,
            pre_gain_db: db2(Some(pre_gain)),
            iterations: search_evaluations + retries + 1,
            search_evaluations,
            true_peak_retries: retries,
            trim_db: db2(Some(g - pre_gain)),
            max_gain_reduction_db: db2(Some(max_gr.max(0.0))),
            mean_gain_reduction_db: db2(Some(stats.sum_reduction_db / n)),
            limiting_time_pct: Some(round_to(100.0 * stats.limited_frames as f64 / n, 2)),
            lookahead_ms: LOOKAHEAD_MS,
            hold_ms: 0.0,
            release_mode: "fixed",
            release_ms: RELEASE_MS,
            oversampling: OVERSAMPLING,
            dither: if s.dither && s.format != OutFormat::Float32 {
                "tpdf"
            } else {
                "none"
            },
            seed: s.seed,
        },
        warnings,
    })
}

type PassResult = (Loudness, LimiterStats, usize);

/// Run `pass` (given the limiter threshold, dBTP) until its true peak is at or under `ceiling`:
/// each retry lowers the threshold by the overshoot plus 0.02 dB, at most
/// [`MAX_TRUE_PEAK_RETRIES`] times. The result, the retries and the final margin.
fn hold_ceiling(
    ceiling: f64,
    mut margin: f64,
    mut pass: impl FnMut(f64) -> Result<PassResult, MasterError>,
) -> Result<(PassResult, u32, f64), MasterError> {
    let mut retries = 0u32;
    loop {
        let r = pass(ceiling - margin)?;
        let over = r.0.true_peak_dbtp.map_or(0.0, |tp| tp - ceiling);
        if over <= 0.0 {
            return Ok((r, retries, margin));
        }
        if retries == MAX_TRUE_PEAK_RETRIES {
            return Err(err(
                "CEILING_UNREACHABLE",
                format!(
                    "The true peak stayed {over:.2} dB over the {ceiling} dBTP ceiling after \
                     {retries} retries"
                ),
            ));
        }
        retries += 1;
        margin += over + 0.02;
    }
}

enum Sink {
    Float(FloatWavSink),
    Pcm(WavSink<i32>, Quantizer, Vec<i32>, f64),
}

/// The final pass: limit, quantize, write and meter the written values.
fn write_pass(
    input: &Path,
    output: &Path,
    gain_db: f64,
    threshold_db: f64,
    info: &audio::Info,
    s: &Settings,
) -> Result<(Loudness, LimiterStats, usize), MasterError> {
    let mut sink = match s.format {
        OutFormat::Float32 => Sink::Float(FloatWavSink::create(
            output,
            info.sample_rate,
            info.channels,
        )),
        f => {
            let bits = f.bits();
            let q = Quantizer::new(bits, s.dither, s.seed);
            let scale = q.scale;
            Sink::Pcm(
                WavSink::create_pcm(output, info.sample_rate, info.channels, bits as u16),
                q,
                Vec::with_capacity(info.channels),
                scale,
            )
        }
    };
    let mut meter = Meter::new(info.sample_rate, info.channels);
    let mut written: Vec<f32> = Vec::with_capacity(info.channels);
    let stats = limited_pass(input, gain_db, threshold_db, &mut |o| match &mut sink {
        Sink::Float(w) => {
            w.write(o);
            meter.push(o);
        }
        Sink::Pcm(w, q, codes, scale) => {
            codes.clear();
            written.clear();
            for x in o {
                let c = q.code(*x);
                codes.push(c);
                written.push((f64::from(c) / *scale) as f32);
            }
            w.write(codes);
            meter.push(&written);
        }
    });
    let stats = match stats {
        Ok(v) => v,
        Err(e) => {
            wavout::discard(output);
            return Err(e);
        }
    };
    let frames = match sink {
        Sink::Float(w) => w.finish(),
        Sink::Pcm(w, ..) => w.finish(),
    }
    .map_err(|e| {
        wavout::discard(output);
        err("WRITE_ERROR", e)
    })?;
    Ok((meter.finish(), stats, frames))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_limiter(x: &[f32], thr: f64) -> (Vec<f32>, LimiterStats) {
        let mut l = Limiter::new(48_000, 1, thr);
        let mut out = Vec::new();
        for s in x {
            l.push(&[*s], &mut |o| out.push(o[0]));
        }
        l.finish(&mut |o| out.push(o[0]));
        (out, l.stats)
    }

    #[test]
    fn limiter_keeps_length_and_delays_nothing_when_idle() {
        let x: Vec<f32> = (0..1000).map(|i| 0.1 * ((i as f32) * 0.05).sin()).collect();
        let (y, st) = run_limiter(&x, 1.0);
        assert_eq!(y.len(), x.len());
        assert_eq!(y, x);
        assert_eq!(st.limited_frames, 0);
    }

    #[test]
    fn limiter_holds_a_step_under_the_threshold_sample_by_sample() {
        let mut x = vec![0.1f32; 4800];
        for v in &mut x[2000..2400] {
            *v = 0.9;
        }
        let (y, st) = run_limiter(&x, 0.5);
        assert!(y.iter().all(|v| v.abs() <= 0.5 + 1e-6), "{:?}", st);
        assert!(st.min_gain < 0.6);
        // The quiet part before the look-ahead window is untouched.
        assert_eq!(y[1000], 0.1);
    }

    fn fake_pass(tp: f64) -> PassResult {
        let l = Loudness {
            lufs: Some(-14.0),
            peak_db: Some(tp),
            peak_linear: 0.0,
            true_peak_dbtp: Some(tp),
            true_peak_linear: 0.0,
            lra: None,
            plr_db: None,
            ungated_lufs: Some(-14.0),
        };
        (
            l,
            LimiterStats {
                frames: 0,
                min_gain: 1.0,
                sum_reduction_db: 0.0,
                limited_frames: 0,
            },
            0,
        )
    }

    #[test]
    fn an_over_ceiling_pass_is_retried_lower_then_refused() {
        // A pass whose true peak lands 0.1 dB over its threshold: -0.92 dBTP is 0.08 over,
        // so the margin grows by 0.08 + 0.02 and the second pass lands at -1.02.
        let mut thresholds = Vec::new();
        let (_, retries, margin) = hold_ceiling(-1.0, 0.02, |thr| {
            thresholds.push(thr);
            Ok(fake_pass(thr + 0.1))
        })
        .unwrap();
        assert_eq!(retries, 1);
        assert!((margin - 0.12).abs() < 1e-9, "{margin}");
        assert_eq!(thresholds.len(), 2);
        assert!(thresholds[1] < thresholds[0]);
        // Never under the ceiling: refused after the retries.
        let mut calls = 0;
        let e = hold_ceiling(-1.0, 0.02, |_| {
            calls += 1;
            Ok(fake_pass(-0.5))
        })
        .unwrap_err();
        assert_eq!(e.code, "CEILING_UNREACHABLE");
        assert_eq!(calls, MAX_TRUE_PEAK_RETRIES + 1);
    }

    #[test]
    fn quantizer_is_seeded_and_bounded() {
        let mut a = Quantizer::new(16, true, 7);
        let mut b = Quantizer::new(16, true, 7);
        let mut c = Quantizer::new(16, true, 8);
        let xs: Vec<f32> = (0..256).map(|i| (i as f32 / 256.0) - 0.5).collect();
        let ca: Vec<i32> = xs.iter().map(|x| a.code(*x)).collect();
        let cb: Vec<i32> = xs.iter().map(|x| b.code(*x)).collect();
        let cc: Vec<i32> = xs.iter().map(|x| c.code(*x)).collect();
        assert_eq!(ca, cb);
        assert_ne!(ca, cc);
        let mut q = Quantizer::new(16, true, 0);
        assert_eq!(q.code(2.0), 32767);
        assert_eq!(q.code(-2.0), -32768);
        let mut plain = Quantizer::new(24, false, 0);
        assert_eq!(plain.code(0.5), 1 << 22);
    }
}
