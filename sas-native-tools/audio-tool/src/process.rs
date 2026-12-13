//! The `process_audio` ops (census §3.16): `normalize`, `eq`, `reverb`, `pitch-shift`, `filter`,
//! `gain`, `limit`. (`compress` waits on its own spec.) The app chains them, each op's output
//! WAV feeding the next, and reads only the exit code.
//!
//! Every op streams: [`Effect`]s take one input frame at a time and hand out output frames as
//! they are final, so memory does not grow with the file. Output is 32-bit float at the input's
//! rate and channel count, never clamped (a later op or the app decides about overs).
//!
//! - `gain`: `x * 10^(db / 20)`, computed in f64.
//! - `normalize`: loudness normalization to [`NORMALIZE_TARGET_LUFS`] integrated (BS.1770-4,
//!   [`crate::loudness::Meter`]), two streamed passes (measure, then one gain for all channels).
//!   T4 parity (mac-a: users must not hear a change), measured on the previous tool: it reported
//!   `"mode":"lufs"` and landed every measurable input on -14.0 LUFS; it applied the plain gain
//!   with no peak handling at all (no limiter, no gain cap, no peak normalization): a 26 dB-PLR
//!   click track at -27.75 LUFS got +13.75 dB and came out at +12.18 dBFS sample peak from a
//!   float input, and hard-clipped at full scale only because an integer input was written back
//!   as integer PCM. This op writes float32 like every op here, so it matches the float case:
//!   the gain is applied unchanged and overs are kept, never clipped (a later op such as `limit`,
//!   or the app, decides about them). An input with no gated loudness (digital silence, under
//!   one 400 ms block, or nothing above the -70 LUFS gate) is copied unchanged, as the previous
//!   tool did (`gain_db` 0).
//! - `eq`: one RBJ biquad (Bristow-Johnson, "Cookbook formulae for audio EQ biquad filter
//!   coefficients", the W3C Audio EQ Cookbook): a low shelf at 120 Hz, a peaking band at 1 kHz
//!   (Q = [`PEAK_Q`]) or a high shelf at 8 kHz (shelf slope S = 1). A shelf's gain at its corner
//!   frequency is half its plateau gain in dB, the peak's at 1 kHz is the full gain.
//! - `filter`: a 4th-order Butterworth lowpass or highpass, two cascaded RBJ biquads with the
//!   Butterworth pole Qs `1 / (2 cos(pi/8))` and `1 / (2 cos(3pi/8))`. The cookbook's bilinear
//!   transform is pre-warped at the cutoff, so the response there is exactly -3.01 dB; the slope is
//!   24 dB per octave.
//! - `limit`: [`crate::master::Limiter`] (look-ahead true-peak limiter, 4x oversampled detector)
//!   at no gain, holding the true peak at [`LIMIT_CEILING_DBTP`]. The limiter runs
//!   [`LIMIT_MARGIN_DB`] under the ceiling for the interpolation error between its detector and a
//!   meter.
//! - `reverb`: an 8-line feedback delay network (Jot & Chaigne, "Digital delay networks for
//!   designing artificial reverberators", AES 90th Convention, 1991; Stautner & Puckette,
//!   "Designing multi-channel reverberators", CMJ 6(1), 1982): delay lengths are distinct primes
//!   between ~15 and ~110 ms scaled by the room size, the feedback matrix is the normalized 8x8
//!   Hadamard matrix (orthogonal, so the loop loses energy only through the per-line gains), each
//!   line's gain `10^(-3 m / (T60 fs))` gives every line the same 60 dB decay time `T60`, and a
//!   one-pole lowpass in each line makes high frequencies die sooner (air and wall absorption).
//!   Channel `c` feeds the lines `i` with `i % channels == c`; output channel `c` sums the lines
//!   with the signs of Hadamard row `c % 7 + 1`, so channels get decorrelated tails. The wet signal
//!   is scaled so its impulse response has unit energy (measured once per network), then mixed
//!   `(1 - wet) * dry + wet * reverb`. The output is the input plus a tail of `T60` plus the
//!   longest delay, where the reverb has decayed 60 dB.
//! - `pitch-shift`: WSOLA time stretch ([`crate::stretch`]) to `2^(s/12)` times the length, then
//!   the band-limited resampler ([`crate::resample`]) back to the original length: duration kept,
//!   every frequency times `2^(s/12)` (formants move with it). The resampling ratio is the best
//!   fraction (continued fractions) whose denominator keeps the resampler's coefficient table
//!   exact and under ~4 MB ([`pitch_fraction`]): an error under 0.45 cent (worst next to
//!   unison, 1 / 4096 of the ratio), a tenth of the smallest audible pitch step.

use crate::master::Limiter;
use crate::resample::Resampler;
use crate::stretch::{self, Stretcher};
use std::f64::consts::PI;

/// `normalize` brings the integrated loudness to this level, LUFS.
pub const NORMALIZE_TARGET_LUFS: f64 = -14.0;
/// `limit`'s true-peak ceiling, dBTP.
pub const LIMIT_CEILING_DBTP: f64 = -1.0;
/// The limiter runs this far under [`LIMIT_CEILING_DBTP`], dB.
pub const LIMIT_MARGIN_DB: f64 = 0.05;
/// Q of `eq`'s 1 kHz peaking band (about 1.4 octaves between the half-gain points).
pub const PEAK_Q: f64 = 1.0;
/// `eq`'s band frequencies: low shelf, peak, high shelf.
pub const EQ_FREQS: [&str; 3] = ["120", "1000", "8000"];
/// Accepted `eq --gain-db`, dB.
pub const EQ_GAIN_RANGE: (f64, f64) = (-24.0, 24.0);
/// Accepted `gain --db`, dB.
pub const GAIN_RANGE: (f64, f64) = (-96.0, 48.0);
/// Accepted `pitch-shift --semitones`: the stretcher's rate range, two octaves either way.
pub const SEMITONE_RANGE: (f64, f64) = (-24.0, 24.0);
/// `pitch-shift`'s resampling fraction has a denominator up to this over the ratio (at least 1).
pub const PITCH_DEN_BUDGET: f64 = 2048.0;
/// `reverb --room-size` default (range 0 to 1).
pub const DEFAULT_ROOM_SIZE: f64 = 0.5;
/// `reverb --wet-level` default (range 0 to 1).
pub const DEFAULT_WET_LEVEL: f64 = 0.3;

/// A streaming effect: frames in, finished frames out (interleaved, whole frames).
pub trait Effect {
    fn push(&mut self, frame: &[f32], out: &mut dyn FnMut(&[f32]));
    /// End of input: hand out what is held (and any tail).
    fn finish(&mut self, out: &mut dyn FnMut(&[f32]));
}

pub fn db_to_lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

/// A fixed linear gain.
pub struct Gain {
    gain: f64,
    buf: Vec<f32>,
}

impl Gain {
    pub fn new(gain: f64) -> Self {
        Self {
            gain,
            buf: Vec::new(),
        }
    }
}

impl Effect for Gain {
    fn push(&mut self, frame: &[f32], out: &mut dyn FnMut(&[f32])) {
        self.buf.clear();
        self.buf
            .extend(frame.iter().map(|s| (f64::from(*s) * self.gain) as f32));
        out(&self.buf);
    }

    fn finish(&mut self, _out: &mut dyn FnMut(&[f32])) {}
}

/// The linear gain that brings integrated loudness `lufs` to [`NORMALIZE_TARGET_LUFS`]; 1 when
/// there is no gated loudness (`None`: silence, too short, or below the absolute gate).
pub fn normalize_gain(lufs: Option<f64>) -> f64 {
    match lufs {
        Some(l) if l.is_finite() => db_to_lin(NORMALIZE_TARGET_LUFS - l),
        _ => 1.0,
    }
}

/// Biquad coefficients normalised by `a0`: `[b0, b1, b2, a1, a2]`.
pub type Coefs = [f64; 5];

fn norm(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Coefs {
    [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0]
}

/// RBJ lowpass at `f` Hz.
pub fn lowpass(f: f64, fs: f64, q: f64) -> Coefs {
    let w0 = 2.0 * PI * f / fs;
    let (sin, cos) = w0.sin_cos();
    let alpha = sin / (2.0 * q);
    norm(
        (1.0 - cos) / 2.0,
        1.0 - cos,
        (1.0 - cos) / 2.0,
        1.0 + alpha,
        -2.0 * cos,
        1.0 - alpha,
    )
}

/// RBJ highpass at `f` Hz.
pub fn highpass(f: f64, fs: f64, q: f64) -> Coefs {
    crate::chop::rbj_highpass(f, fs, q)
}

/// RBJ peaking EQ at `f` Hz, `gain_db` at the centre.
pub fn peaking(f: f64, fs: f64, q: f64, gain_db: f64) -> Coefs {
    let a = 10f64.powf(gain_db / 40.0);
    let w0 = 2.0 * PI * f / fs;
    let (sin, cos) = w0.sin_cos();
    let alpha = sin / (2.0 * q);
    norm(
        1.0 + alpha * a,
        -2.0 * cos,
        1.0 - alpha * a,
        1.0 + alpha / a,
        -2.0 * cos,
        1.0 - alpha / a,
    )
}

/// RBJ shelf at `f` Hz (slope S = 1), plateau `gain_db` below (`low`) or above `f`.
pub fn shelf(f: f64, fs: f64, gain_db: f64, low: bool) -> Coefs {
    let a = 10f64.powf(gain_db / 40.0);
    let w0 = 2.0 * PI * f / fs;
    let (sin, cos) = w0.sin_cos();
    // S = 1: alpha = sin/2 * sqrt((A + 1/A)(1/S - 1) + 2) = sin/2 * sqrt(2).
    let alpha = sin / 2.0 * 2f64.sqrt();
    let ra = 2.0 * a.sqrt() * alpha;
    if low {
        norm(
            a * ((a + 1.0) - (a - 1.0) * cos + ra),
            2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
            a * ((a + 1.0) - (a - 1.0) * cos - ra),
            (a + 1.0) + (a - 1.0) * cos + ra,
            -2.0 * ((a - 1.0) + (a + 1.0) * cos),
            (a + 1.0) + (a - 1.0) * cos - ra,
        )
    } else {
        norm(
            a * ((a + 1.0) + (a - 1.0) * cos + ra),
            -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
            a * ((a + 1.0) + (a - 1.0) * cos - ra),
            (a + 1.0) - (a - 1.0) * cos + ra,
            2.0 * ((a - 1.0) - (a + 1.0) * cos),
            (a + 1.0) - (a - 1.0) * cos - ra,
        )
    }
}

/// `eq`'s one band for `freq` (one of [`EQ_FREQS`], in Hz).
pub fn eq_band(freq: f64, fs: f64, gain_db: f64) -> Coefs {
    if freq < 500.0 {
        shelf(freq, fs, gain_db, true)
    } else if freq > 4000.0 {
        shelf(freq, fs, gain_db, false)
    } else {
        peaking(freq, fs, PEAK_Q, gain_db)
    }
}

/// The two pole Qs of a 4th-order Butterworth filter.
pub fn butterworth4_qs() -> [f64; 2] {
    [
        1.0 / (2.0 * (PI / 8.0).cos()),
        1.0 / (2.0 * (3.0 * PI / 8.0).cos()),
    ]
}

/// `filter`'s cascade: 4th-order Butterworth at `cutoff` Hz.
pub fn butterworth4(cutoff: f64, fs: f64, low: bool) -> Vec<Coefs> {
    butterworth4_qs()
        .iter()
        .map(|q| {
            if low {
                lowpass(cutoff, fs, *q)
            } else {
                highpass(cutoff, fs, *q)
            }
        })
        .collect()
}

/// Cascaded biquads, transposed direct form II, f64 state per channel.
pub struct Biquads {
    coefs: Vec<Coefs>,
    /// Per section, per channel: the two state values.
    state: Vec<Vec<[f64; 2]>>,
    buf: Vec<f32>,
}

impl Biquads {
    pub fn new(coefs: Vec<Coefs>, channels: usize) -> Self {
        let state = vec![vec![[0.0; 2]; channels]; coefs.len()];
        Self {
            coefs,
            state,
            buf: Vec::new(),
        }
    }
}

impl Effect for Biquads {
    fn push(&mut self, frame: &[f32], out: &mut dyn FnMut(&[f32])) {
        self.buf.clear();
        for (c, s) in frame.iter().enumerate() {
            let mut x = f64::from(*s);
            for (k, st) in self.coefs.iter().zip(self.state.iter_mut()) {
                let [b0, b1, b2, a1, a2] = *k;
                let st = &mut st[c];
                let y = b0 * x + st[0];
                st[0] = b1 * x - a1 * y + st[1];
                st[1] = b2 * x - a2 * y;
                x = y;
            }
            self.buf.push(x as f32);
        }
        out(&self.buf);
    }

    fn finish(&mut self, _out: &mut dyn FnMut(&[f32])) {}
}

/// `limit`: the master limiter at no gain.
pub struct Limit(Limiter);

impl Limit {
    pub fn new(rate: u32, channels: usize) -> Self {
        Self(Limiter::new(
            rate,
            channels,
            db_to_lin(LIMIT_CEILING_DBTP - LIMIT_MARGIN_DB),
        ))
    }
}

impl Effect for Limit {
    fn push(&mut self, frame: &[f32], out: &mut dyn FnMut(&[f32])) {
        self.0.push(frame, &mut |o| out(o));
    }

    fn finish(&mut self, out: &mut dyn FnMut(&[f32])) {
        self.0.finish(&mut |o| out(o));
    }
}

/// `pitch-shift`: stretch by the pitch ratio, then resample back to the input's length.
pub struct PitchShift {
    ch: usize,
    stretcher: Stretcher,
    resampler: Resampler,
    received: usize,
    written: usize,
}

impl PitchShift {
    /// `semitones` within [`SEMITONE_RANGE`] (the caller checks).
    pub fn new(rate: u32, channels: usize, semitones: f64) -> Self {
        let ratio = 2f64.powf(semitones / 12.0);
        let stretch_rate = (1.0 / ratio).clamp(stretch::MIN_RATE, stretch::MAX_RATE);
        // Resampling from `num` to `den` frames shortens by den / num and raises by num / den.
        let (num, den) = pitch_fraction(ratio);
        Self {
            ch: channels.max(1),
            stretcher: Stretcher::new(rate, channels, stretch_rate),
            resampler: Resampler::new(num, den, channels),
            received: 0,
            written: 0,
        }
    }
}

/// `pitch-shift`'s resampling fraction for a pitch ratio: the resampler tabulates `den + 1` rows
/// of a kernel that is `ratio` times longer when shortening, so the denominator is bounded by
/// [`PITCH_DEN_BUDGET`] / `max(1, ratio)`.
pub fn pitch_fraction(ratio: f64) -> (u32, u32) {
    best_fraction(ratio, (PITCH_DEN_BUDGET / ratio.max(1.0)) as u64)
}

/// The fraction `num / den` closest to `x > 0` with `den <= max_den`, from the continued-fraction
/// convergents and the best semiconvergent (Khinchin, "Continued Fractions", §6).
pub fn best_fraction(x: f64, max_den: u64) -> (u32, u32) {
    let (mut p0, mut q0, mut p1, mut q1) = (0u64, 1u64, 1u64, 0u64);
    let mut v = x;
    loop {
        let a = v.floor() as u64;
        let (p2, q2) = (a * p1 + p0, a * q1 + q0);
        if q2 > max_den {
            // Best semiconvergent under the bound, against the last convergent.
            let k = (max_den - q0) / q1;
            let (ps, qs) = (k * p1 + p0, k * q1 + q0);
            let err = |p: u64, q: u64| (p as f64 / q as f64 - x).abs();
            if qs > 0 && err(ps, qs) < err(p1, q1) {
                (p1, q1) = (ps, qs);
            }
            break;
        }
        (p0, q0, p1, q1) = (p1, q1, p2, q2);
        let frac = v - a as f64;
        if frac < 1e-12 {
            break;
        }
        v = 1.0 / frac;
    }
    (p1 as u32, q1 as u32)
}

/// Feed the stretcher's output (any number of frames) through the resampler, writing at most
/// `cap` frames in all.
fn resample_into(
    rs: &mut Resampler,
    ch: usize,
    o: &[f32],
    written: &mut usize,
    cap: usize,
    out: &mut dyn FnMut(&[f32]),
) {
    for f in o.chunks_exact(ch) {
        rs.push(f, &mut |r| {
            if *written < cap {
                *written += 1;
                out(r);
            }
        });
    }
}

impl Effect for PitchShift {
    fn push(&mut self, frame: &[f32], out: &mut dyn FnMut(&[f32])) {
        self.received += 1;
        let Self {
            ch,
            stretcher,
            resampler,
            received,
            written,
        } = self;
        stretcher.push(frame, &mut |o| {
            resample_into(resampler, *ch, o, written, *received, out)
        });
    }

    fn finish(&mut self, out: &mut dyn FnMut(&[f32])) {
        let Self {
            ch,
            stretcher,
            resampler,
            received,
            written,
        } = self;
        let cap = *received;
        stretcher.finish(&mut |o| resample_into(resampler, *ch, o, written, cap, out));
        resampler.finish(&mut |r| {
            if *written < cap {
                *written += 1;
                out(r);
            }
        });
        let zeros = vec![0.0f32; *ch];
        while *written < cap {
            *written += 1;
            out(&zeros);
        }
    }
}

const LINES: usize = 8;
/// Base delay lengths at room size 0.5, ms (scaled by `0.5 + room`, then moved to distinct primes).
const BASE_DELAYS_MS: [f64; LINES] = [29.7, 37.1, 41.1, 43.7, 53.3, 59.9, 67.1, 73.3];
/// In-loop lowpass coefficient (`y = (1 - d) x + d y[-1]`).
const DAMPING: f64 = 0.2;

/// `T60` for a room size in [0, 1], seconds: 0.4 s to 4 s.
pub fn reverb_t60(room: f64) -> f64 {
    0.4 + 3.6 * room
}

fn is_prime(n: usize) -> bool {
    n >= 2
        && (2..)
            .take_while(|d| d * d <= n)
            .all(|d| !n.is_multiple_of(d))
}

/// The in-place, normalised 8-point Walsh-Hadamard transform.
fn hadamard(v: &mut [f64; LINES]) {
    let mut h = 1;
    while h < LINES {
        for i in (0..LINES).step_by(2 * h) {
            for j in i..i + h {
                let (a, b) = (v[j], v[j + h]);
                v[j] = a + b;
                v[j + h] = a - b;
            }
        }
        h *= 2;
    }
    let s = 1.0 / (LINES as f64).sqrt();
    for x in v.iter_mut() {
        *x *= s;
    }
}

/// Sign of entry `(row, col)` of the 8x8 Sylvester-Hadamard matrix.
fn hadamard_sign(row: usize, col: usize) -> f64 {
    if (row & col).count_ones().is_multiple_of(2) {
        1.0
    } else {
        -1.0
    }
}

/// The FDN reverb (see the module notes).
#[derive(Clone)]
pub struct Reverb {
    ch: usize,
    wet: f64,
    wet_gain: f64,
    lines: Vec<Vec<f64>>,
    pos: [usize; LINES],
    gains: [f64; LINES],
    lp: [f64; LINES],
    /// Output signs per channel.
    signs: Vec<[f64; LINES]>,
    tail_frames: usize,
    x: Vec<f64>,
    y: Vec<f64>,
    buf: Vec<f32>,
}

impl Reverb {
    /// `room` and `wet` in [0, 1] (the caller checks).
    pub fn new(rate: u32, channels: usize, room: f64, wet: f64) -> Self {
        let fs = f64::from(rate);
        let ch = channels.max(1);
        let t60 = reverb_t60(room);
        let mut lens = [0usize; LINES];
        for (i, ms) in BASE_DELAYS_MS.iter().enumerate() {
            let mut n = ((ms / 1000.0) * (0.5 + room) * fs).round().max(2.0) as usize;
            while !is_prime(n) || lens[..i].contains(&n) {
                n += 1;
            }
            lens[i] = n;
        }
        let mut gains = [0.0; LINES];
        for (g, m) in gains.iter_mut().zip(lens) {
            *g = 10f64.powf(-3.0 * m as f64 / (t60 * fs));
        }
        let signs = (0..ch)
            .map(|c| {
                let row = c % (LINES - 1) + 1;
                std::array::from_fn(|i| hadamard_sign(row, i))
            })
            .collect();
        let longest = *lens.iter().max().expect("eight lines");
        let mut r = Self {
            ch,
            wet,
            wet_gain: 1.0,
            lines: lens.iter().map(|m| vec![0.0; *m]).collect(),
            pos: [0; LINES],
            gains,
            lp: [0.0; LINES],
            signs,
            tail_frames: ((t60 * fs).ceil() as usize) + longest,
            x: vec![0.0; ch],
            y: vec![0.0; ch],
            buf: vec![0.0; ch],
        };
        r.wet_gain = 1.0 / r.impulse_energy().sqrt().max(1e-12);
        r
    }

    /// Frames of tail added after the input.
    pub fn tail_frames(&self) -> usize {
        self.tail_frames
    }

    /// Energy of channel 0's unscaled wet response to a unit impulse on channel 0.
    fn impulse_energy(&self) -> f64 {
        let mut probe = self.clone();
        let mut x = vec![0.0f64; self.ch];
        let mut y = vec![0.0f64; self.ch];
        let mut e = 0.0;
        x[0] = 1.0;
        for n in 0..self.tail_frames {
            probe.step(&x, &mut y);
            e += y[0] * y[0];
            if n == 0 {
                x[0] = 0.0;
            }
        }
        e
    }

    /// One frame through the network: `y` gets the unscaled wet output per channel.
    fn step(&mut self, x: &[f64], y: &mut [f64]) {
        let mut v = [0.0f64; LINES];
        for (i, vi) in v.iter_mut().enumerate() {
            let raw = self.lines[i][self.pos[i]];
            self.lp[i] = (1.0 - DAMPING) * raw + DAMPING * self.lp[i];
            *vi = self.lp[i];
        }
        for (c, yc) in y.iter_mut().enumerate() {
            *yc = self.signs[c].iter().zip(&v).map(|(s, a)| s * a).sum();
        }
        hadamard(&mut v);
        for i in 0..LINES {
            let mut w = v[i] * self.gains[i] + x[i % self.ch];
            if w.abs() < 1e-30 {
                w = 0.0;
            }
            self.lines[i][self.pos[i]] = w;
            self.pos[i] = (self.pos[i] + 1) % self.lines[i].len();
        }
    }

    fn frame(&mut self, dry: &[f32], out: &mut dyn FnMut(&[f32])) {
        // Line i is fed channel i % ch: past eight channels the extra ones only pass dry.
        for (c, xc) in self.x.iter_mut().enumerate() {
            *xc = f64::from(dry.get(c).copied().unwrap_or(0.0));
        }
        let (x, mut y) = (std::mem::take(&mut self.x), std::mem::take(&mut self.y));
        self.step(&x, &mut y);
        for c in 0..self.ch {
            self.buf[c] = ((1.0 - self.wet) * x[c] + self.wet * self.wet_gain * y[c]) as f32;
        }
        (self.x, self.y) = (x, y);
        out(&self.buf);
    }
}

impl Effect for Reverb {
    fn push(&mut self, frame: &[f32], out: &mut dyn FnMut(&[f32])) {
        self.frame(frame, out);
    }

    fn finish(&mut self, out: &mut dyn FnMut(&[f32])) {
        let zeros = vec![0.0f32; self.ch];
        for _ in 0..self.tail_frames {
            self.frame(&zeros, out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hadamard_is_orthonormal() {
        for k in 0..LINES {
            let mut v = [0.0; LINES];
            v[k] = 1.0;
            hadamard(&mut v);
            let e: f64 = v.iter().map(|x| x * x).sum();
            assert!((e - 1.0).abs() < 1e-12);
            for (i, x) in v.iter().enumerate() {
                assert!((x - hadamard_sign(k, i) / (LINES as f64).sqrt()).abs() < 1e-12);
            }
        }
    }

    #[test]
    fn best_fraction_is_close_and_bounded() {
        assert_eq!(best_fraction(1.0, 512), (1, 1));
        assert_eq!(best_fraction(2.0, 512), (2, 1));
        assert_eq!(best_fraction(0.25, 512), (1, 4));
        assert_eq!(best_fraction(std::f64::consts::PI, 10), (22, 7));
        assert_eq!(best_fraction(std::f64::consts::PI, 200), (355, 113));
        for st in -24_000..=24_000 {
            let x = 2f64.powf(f64::from(st) / 12_000.0);
            let (p, q) = pitch_fraction(x);
            assert!(f64::from(q) * x.max(1.0) <= PITCH_DEN_BUDGET && q > 0);
            let cents = 1200.0 * (f64::from(p) / f64::from(q) / x).log2();
            assert!(cents.abs() < 0.45, "{st}: {p}/{q} {cents}");
        }
    }

    #[test]
    fn reverb_delays_are_distinct_primes() {
        for room in [0.0, 0.5, 1.0] {
            let r = Reverb::new(48_000, 2, room, 0.3);
            let lens: Vec<usize> = r.lines.iter().map(Vec::len).collect();
            for (i, n) in lens.iter().enumerate() {
                assert!(is_prime(*n));
                assert!(!lens[..i].contains(n));
            }
        }
    }
}
