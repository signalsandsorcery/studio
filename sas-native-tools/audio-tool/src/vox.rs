//! `vox`: sing a line from spoken syllables (census §3.15, spec v3 as the app's `buildVoxSpec`
//! writes it and `plugin-sdk.types.ts` `VocalSyllableSpec` documents it).
//!
//! Each syllable is a short speech WAV (the app's TTS output, 16-bit 44.1 kHz) forced onto a
//! note at a time slot; the syllables are mixed into one mono line of `durationSec`, peak-
//! normalized to [`OUTPUT_PEAK`] (the SDK: "each rendered lane is peak-normalized").
//!
//! Per syllable:
//! 1. Load (WAV, mono mixdown, resampled to `sampleRate` if needed); a `wavSegment` takes piece
//!    `index` of `count` cut at the longest unvoiced gaps (the app's "sliced at f0 gaps"); the
//!    fragment is trimmed of leading and trailing silence (-40 dB); `reverse` reverses it.
//! 2. `kind: "inhale"`: the raw fragment, no analysis and no pitch, placed at the slot.
//! 3. Pitch analysis: YIN (de Cheveigné & Kawahara, "YIN, a fundamental frequency estimator for
//!    speech and music", JASA 111(4), 2002), cumulative-mean-normalized difference with an
//!    absolute threshold and parabolic interpolation, 5 ms hop, 60-1000 Hz, frames under -30 dB
//!    of the loudest frame unvoiced. A syllable with fewer than 3 voiced frames carries no pitch:
//!    it is reported in `unvoiced_indices` and only time-fitted.
//! 4. Regions: onset consonants (before the first voiced frame), vowel nucleus (voiced span),
//!    coda. Time fit by `timeMode`: `fill` keeps the consonants at the spoken rate and
//!    stretches the nucleus to the slot (uniformly when the consonants leave the nucleus under a
//!    quarter of the slot); `natural` keeps the spoken rate from the slot onset; `vowel` is fill,
//!    except that a nucleus compressed more than 2x stays at 2x with the onset kept, and the tail
//!    is cut at the slot end. `align: "nucleus"` puts the nucleus on `startSec` with the onset
//!    leaning in before it.
//! 5. Pitch and time by TD-PSOLA (Moulines & Charpentier, "Pitch-synchronous waveform processing
//!    techniques for text-to-speech synthesis using diphones", Speech Communication 9, 1990):
//!    pitch marks on the source's periods; synthesis marks one target period apart; each places
//!    the Hann-windowed two-period grain of the nearest source mark (time-mapped), so the
//!    spectral envelope (formants) is kept while the pitch moves. `formantWarp` resamples each
//!    grain by its factor (>1 raises the formants: "shrinks the apparent head"). Unvoiced parts
//!    use fixed 5 ms grains at the mapped position with a seeded position jitter.
//! 6. The target pitch per synthesis mark: `pitchMode` `lock` (the note), `contour` (the note
//!    plus `contourDepth` times the speech contour about its median), `natural` (the speech
//!    contour plus `transposeSemitones`); `pitches` (melisma) replaces the note by steps whose
//!    `durSec` shares are normalized over the nucleus; an onset scoop from `scoopCents` below, or
//!    a glide from `legatoFromMidi`, settles over `scoopMs`; `retuneMs` is a one-pole approach
//!    time constant (0 = hard lock); `jitter` (semitones) and `driftCents` are seeded random
//!    walks; `vibrato` adds a sine onsetting after `onsetMs` and rising over `riseMs`, with a
//!    coupled loudness wobble `ampDepth`; `humanize` adds per-syllable seeded pitch and timing
//!    offsets and vibrato rate/depth variation.
//! 7. Colour (only when asked for, by STFT): `breath` and `breathiness` lerp each frame towards
//!    noise with the same smoothed spectral envelope and energy (aperiodicity); `tilt` and
//!    `singersFormant` are spectral gains (see [`tilt_db`], [`singers_formant_db`]).
//! 8. `envelope` shape, 5 ms edge fades, `gain`, then mixed at the slot.
//!
//! Every seeded choice derives from `humanize.seed` (1 when absent) and the syllable index, so
//! one spec renders bit-identically.
//!
//! Memory: the line is held whole (syllables overlap and may arrive in any order), at most
//! [`MAX_DURATION_SEC`] of mono f32; each fragment and the decoded syllable WAVs (cached per
//! path) are a few seconds each.

use std::collections::HashMap;
use std::f64::consts::PI;
use std::path::Path;
use std::rc::Rc;

use rustfft::num_complex::Complex;
use rustfft::FftPlanner;
use serde::Deserialize;

use crate::{audio, master::SplitMix64, resample};

/// The only spec version accepted.
pub const SPEC_VERSION: u32 = 3;
/// Most syllables in one spec (the app's own cap).
pub const MAX_SYLLABLES: usize = 2048;
/// Longest line, seconds (20 minutes of mono f32 at 44.1 kHz is 212 MB).
pub const MAX_DURATION_SEC: f64 = 1200.0;
/// Output peak after normalization, linear (-1 dBFS).
pub const OUTPUT_PEAK: f32 = 0.891_250_9;

const EDGE_FADE_S: f64 = 0.005;
const F0_MIN: f64 = 60.0;
const F0_MAX: f64 = 1000.0;
const HOP_S: f64 = 0.005;
const YIN_WINDOW_S: f64 = 0.025;
const YIN_THRESHOLD: f64 = 0.2;
const VOICED_GATE_DB: f64 = -30.0;
const TRIM_DB: f64 = -40.0;
const UNVOICED_GRAIN_S: f64 = 0.005;
/// The nucleus keeps at least this share of a `fill` slot, else the whole fragment is scaled.
const MIN_NUCLEUS_SHARE: f64 = 0.25;
/// `vowel` never compresses the nucleus more than this.
const VOWEL_MAX_COMPRESSION: f64 = 2.0;

fn one() -> f64 {
    1.0
}
fn minus_one() -> f64 {
    -1.0
}
fn scoop_ms_default() -> f64 {
    120.0
}
fn lock() -> String {
    "lock".into()
}
fn fill() -> String {
    "fill".into()
}
fn syllable() -> String {
    "syllable".into()
}
fn none() -> String {
    "none".into()
}
fn start() -> String {
    "start".into()
}
fn vib_rate() -> f64 {
    5.2
}
fn vib_depth() -> f64 {
    40.0
}
fn vib_onset() -> f64 {
    350.0
}
fn vib_rise() -> f64 {
    250.0
}
fn vib_amp() -> f64 {
    0.12
}

/// The spec file. Unknown fields are ignored.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Spec {
    pub spec_version: u32,
    pub sample_rate: u32,
    pub duration_sec: f64,
    #[serde(default)]
    pub humanize: Option<Humanize>,
    pub syllables: Vec<Syllable>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Humanize {
    #[serde(default = "one")]
    pub seed: f64,
    #[serde(default)]
    pub pitch_cents: f64,
    #[serde(default)]
    pub timing_ms: f64,
    #[serde(default)]
    pub vibrato_jitter: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vibrato {
    #[serde(default = "vib_rate")]
    pub rate_hz: f64,
    #[serde(default = "vib_depth")]
    pub depth_cents: f64,
    #[serde(default = "vib_onset")]
    pub onset_ms: f64,
    #[serde(default = "vib_rise")]
    pub rise_ms: f64,
    #[serde(default = "vib_amp")]
    pub amp_depth: f64,
    #[serde(default)]
    pub phase_deg: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PitchStep {
    pub midi: f64,
    pub dur_sec: f64,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub count: usize,
    pub index: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Syllable {
    pub wav: String,
    pub midi: f64,
    pub start_sec: f64,
    pub dur_sec: f64,
    #[serde(default = "one")]
    pub formant_warp: f64,
    #[serde(default)]
    pub breath: f64,
    #[serde(default)]
    pub jitter: f64,
    #[serde(default = "lock")]
    pub pitch_mode: String,
    #[serde(default = "one")]
    pub contour_depth: f64,
    #[serde(default)]
    pub transpose_semitones: f64,
    #[serde(default = "fill")]
    pub time_mode: String,
    #[serde(default = "one")]
    pub gain: f64,
    #[serde(default)]
    pub reverse: bool,
    #[serde(default = "syllable")]
    pub kind: String,
    #[serde(default)]
    pub retune_ms: f64,
    #[serde(default)]
    pub scoop_cents: f64,
    #[serde(default = "scoop_ms_default")]
    pub scoop_ms: f64,
    #[serde(default = "minus_one")]
    pub legato_from_midi: f64,
    #[serde(default)]
    pub drift_cents: f64,
    #[serde(default = "none")]
    pub envelope: String,
    #[serde(default = "start")]
    pub align: String,
    #[serde(default)]
    pub singers_formant: f64,
    #[serde(default)]
    pub tilt: f64,
    #[serde(default)]
    pub vibrato: Option<Vibrato>,
    #[serde(default)]
    pub breathiness: Option<[f64; 2]>,
    #[serde(default)]
    pub pitches: Option<Vec<PitchStep>>,
    #[serde(default)]
    pub wav_segment: Option<Segment>,
}

/// A failure, with its envelope code.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoxError {
    pub code: &'static str,
    pub message: String,
}

fn spec_err(message: impl Into<String>) -> VoxError {
    VoxError {
        code: "INVALID_SPEC",
        message: message.into(),
    }
}

/// The rendered line.
#[derive(Debug, Clone, PartialEq)]
pub struct Rendered {
    /// Mono samples, `round(durationSec * sampleRate)` long.
    pub samples: Vec<f32>,
    /// Syllables (not inhales) that carried no pitch, ascending.
    pub unvoiced: Vec<usize>,
}

fn finite(name: &str, i: usize, v: f64) -> Result<f64, VoxError> {
    if v.is_finite() {
        Ok(v)
    } else {
        Err(spec_err(format!(
            "syllables[{i}].{name} must be a finite number"
        )))
    }
}

fn one_of(name: &str, i: usize, v: &str, allowed: &[&str]) -> Result<(), VoxError> {
    if allowed.contains(&v) {
        Ok(())
    } else {
        Err(spec_err(format!(
            "syllables[{i}].{name} must be one of {}, got {v}",
            allowed.join("|")
        )))
    }
}

/// Refuse a spec the renderer cannot honour. Knobs with a documented range are clamped to it
/// when rendering, not refused.
pub fn validate(spec: &Spec) -> Result<(), VoxError> {
    if spec.spec_version != SPEC_VERSION {
        return Err(spec_err(format!(
            "specVersion must be {SPEC_VERSION}, got {}",
            spec.spec_version
        )));
    }
    if !(8_000..=192_000).contains(&spec.sample_rate) {
        return Err(spec_err(format!(
            "sampleRate must be in [8000, 192000], got {}",
            spec.sample_rate
        )));
    }
    if !(spec.duration_sec.is_finite()
        && spec.duration_sec > 0.0
        && spec.duration_sec <= MAX_DURATION_SEC)
    {
        return Err(spec_err(format!(
            "durationSec must be in (0, {MAX_DURATION_SEC}], got {}",
            spec.duration_sec
        )));
    }
    if spec.syllables.is_empty() || spec.syllables.len() > MAX_SYLLABLES {
        return Err(spec_err(format!(
            "syllables must hold 1 to {MAX_SYLLABLES} entries, got {}",
            spec.syllables.len()
        )));
    }
    if let Some(h) = &spec.humanize {
        for (n, v) in [
            ("seed", h.seed),
            ("pitchCents", h.pitch_cents),
            ("timingMs", h.timing_ms),
            ("vibratoJitter", h.vibrato_jitter),
        ] {
            if !v.is_finite() {
                return Err(spec_err(format!("humanize.{n} must be a finite number")));
            }
        }
    }
    for (i, s) in spec.syllables.iter().enumerate() {
        if s.wav.is_empty() {
            return Err(spec_err(format!("syllables[{i}].wav is empty")));
        }
        let midi = finite("midi", i, s.midi)?;
        if !(0.0..=127.0).contains(&midi) {
            return Err(spec_err(format!(
                "syllables[{i}].midi must be in [0, 127], got {midi}"
            )));
        }
        if finite("startSec", i, s.start_sec)? < 0.0 {
            return Err(spec_err(format!("syllables[{i}].startSec must be >= 0")));
        }
        if finite("durSec", i, s.dur_sec)? <= 0.0 {
            return Err(spec_err(format!("syllables[{i}].durSec must be > 0")));
        }
        for (n, v) in [
            ("formantWarp", s.formant_warp),
            ("breath", s.breath),
            ("jitter", s.jitter),
            ("contourDepth", s.contour_depth),
            ("transposeSemitones", s.transpose_semitones),
            ("gain", s.gain),
            ("retuneMs", s.retune_ms),
            ("scoopCents", s.scoop_cents),
            ("scoopMs", s.scoop_ms),
            ("legatoFromMidi", s.legato_from_midi),
            ("driftCents", s.drift_cents),
            ("singersFormant", s.singers_formant),
            ("tilt", s.tilt),
        ] {
            finite(n, i, v)?;
        }
        one_of(
            "pitchMode",
            i,
            &s.pitch_mode,
            &["lock", "natural", "contour"],
        )?;
        one_of("timeMode", i, &s.time_mode, &["fill", "natural", "vowel"])?;
        one_of("kind", i, &s.kind, &["syllable", "inhale"])?;
        one_of(
            "envelope",
            i,
            &s.envelope,
            &["none", "swell", "fall", "accent"],
        )?;
        one_of("align", i, &s.align, &["start", "nucleus"])?;
        if let Some(v) = &s.vibrato {
            for (n, x) in [
                ("vibrato.rateHz", v.rate_hz),
                ("vibrato.depthCents", v.depth_cents),
                ("vibrato.onsetMs", v.onset_ms),
                ("vibrato.riseMs", v.rise_ms),
                ("vibrato.ampDepth", v.amp_depth),
                ("vibrato.phaseDeg", v.phase_deg),
            ] {
                finite(n, i, x)?;
            }
        }
        if let Some(b) = &s.breathiness {
            finite("breathiness[0]", i, b[0])?;
            finite("breathiness[1]", i, b[1])?;
        }
        if let Some(p) = &s.pitches {
            for (k, st) in p.iter().enumerate() {
                let m = finite("pitches.midi", i, st.midi)?;
                let d = finite("pitches.durSec", i, st.dur_sec)?;
                if !(0.0..=127.0).contains(&m) || d <= 0.0 {
                    return Err(spec_err(format!(
                        "syllables[{i}].pitches[{k}] needs midi in [0, 127] and durSec > 0"
                    )));
                }
            }
        }
        if let Some(g) = s.wav_segment {
            if g.count == 0 || g.index >= g.count {
                return Err(spec_err(format!(
                    "syllables[{i}].wavSegment needs count >= 1 and index < count, got {}/{}",
                    g.index, g.count
                )));
            }
        }
    }
    Ok(())
}

/// Decode `path` to mono at `rate`.
fn load(path: &str, rate: u32) -> Result<Vec<f32>, VoxError> {
    let (data, info) = audio::decode(
        Path::new(path),
        |_, _| Vec::new(),
        |d: &mut Vec<f32>, f| d.push(audio::mono_of(f)),
    )
    .map_err(|e| VoxError {
        code: "AUDIO_FILE_ERROR",
        message: e.0,
    })?;
    Ok(if info.sample_rate == rate {
        data
    } else {
        resample::resample(&data, info.sample_rate, rate, 1)
    })
}

/// RMS per frame of `len` samples.
fn frame_rms(x: &[f32], len: usize) -> Vec<f64> {
    x.chunks(len.max(1))
        .map(|c| (c.iter().map(|v| f64::from(*v).powi(2)).sum::<f64>() / c.len() as f64).sqrt())
        .collect()
}

/// `x` without its leading and trailing frames under [`TRIM_DB`] of the loudest 5 ms frame.
fn trim(x: &[f32], rate: u32) -> Vec<f32> {
    let fr = (0.005 * f64::from(rate)).round().max(1.0) as usize;
    let rms = frame_rms(x, fr);
    let max = rms.iter().copied().fold(0.0, f64::max);
    if max <= 0.0 {
        return Vec::new();
    }
    let thr = max * 10f64.powf(TRIM_DB / 20.0);
    let first = rms.iter().position(|r| *r >= thr).unwrap_or(0);
    let last = rms.iter().rposition(|r| *r >= thr).unwrap_or(0);
    x[first * fr..((last + 1) * fr).min(x.len())].to_vec()
}

/// Pitch analysis of a fragment.
struct Analysis {
    hop: usize,
    voiced: Vec<bool>,
    /// Hz per frame (0 where unvoiced).
    f0: Vec<f64>,
    rate: f64,
}

impl Analysis {
    fn frame_of(&self, pos: f64) -> usize {
        ((pos / self.hop as f64).round().max(0.0) as usize).min(self.voiced.len().saturating_sub(1))
    }

    fn voiced_at(&self, pos: f64) -> bool {
        !self.voiced.is_empty() && self.voiced[self.frame_of(pos)]
    }

    /// f0 at `pos`, interpolated between voiced frames; the nearest voiced value outside them.
    fn f0_at(&self, pos: f64) -> f64 {
        let k = pos / self.hop as f64;
        let lo = k.floor().max(0.0) as usize;
        let n = self.f0.len();
        let prev = (0..=lo.min(n - 1)).rev().find(|&i| self.voiced[i]);
        let next = (lo + 1..n).find(|&i| self.voiced[i]);
        match (prev, next) {
            (Some(a), Some(b)) => {
                let t = ((k - a as f64) / (b - a) as f64).clamp(0.0, 1.0);
                self.f0[a] + (self.f0[b] - self.f0[a]) * t
            }
            (Some(a), None) => self.f0[a],
            (None, Some(b)) => self.f0[b],
            (None, None) => 100.0,
        }
    }

    fn voiced_count(&self) -> usize {
        self.voiced.iter().filter(|v| **v).count()
    }

    /// First voiced frame start and last voiced frame end, samples.
    fn nucleus(&self, len: usize) -> Option<(usize, usize)> {
        let a = self.voiced.iter().position(|v| *v)?;
        let b = self.voiced.iter().rposition(|v| *v)?;
        let half = self.hop / 2;
        Some((
            (a * self.hop).saturating_sub(half),
            ((b * self.hop) + half).min(len),
        ))
    }

    /// Median voiced pitch, MIDI.
    fn median_midi(&self) -> f64 {
        let mut v: Vec<f64> = self
            .f0
            .iter()
            .zip(&self.voiced)
            .filter(|(_, v)| **v)
            .map(|(f, _)| hz_midi(*f))
            .collect();
        if v.is_empty() {
            return 60.0;
        }
        v.sort_by(f64::total_cmp);
        v[v.len() / 2]
    }
}

fn hz_midi(f: f64) -> f64 {
    69.0 + 12.0 * (f / 440.0).log2()
}

fn midi_hz(m: f64) -> f64 {
    440.0 * 2f64.powf((m - 69.0) / 12.0)
}

/// YIN pitch track of `x` (see the module notes).
fn analyze(x: &[f32], rate: u32) -> Analysis {
    let r = f64::from(rate);
    let hop = (HOP_S * r).round().max(1.0) as usize;
    let w = (YIN_WINDOW_S * r).round() as usize;
    let min_lag = (r / F0_MAX).floor().max(2.0) as usize;
    let max_lag = (r / F0_MIN).ceil() as usize;
    let n = w + max_lag;
    let size = (n + w).next_power_of_two();
    let mut planner = FftPlanner::<f64>::new();
    let fwd = planner.plan_fft_forward(size);
    let inv = planner.plan_fft_inverse(size);
    let frames = x.len().div_ceil(hop);
    let mut rms = Vec::with_capacity(frames);
    let mut f0 = Vec::with_capacity(frames);
    let at = |i: isize| -> f64 {
        if i >= 0 && (i as usize) < x.len() {
            f64::from(x[i as usize])
        } else {
            0.0
        }
    };
    let mut seg = vec![0.0f64; n];
    let mut a = vec![Complex::new(0.0, 0.0); size];
    let mut b = vec![Complex::new(0.0, 0.0); size];
    let mut prefix = vec![0.0f64; n + 1];
    let mut d = vec![0.0f64; max_lag + 1];
    for k in 0..frames {
        let s0 = (k * hop) as isize - (w / 2) as isize;
        for (j, v) in seg.iter_mut().enumerate() {
            *v = at(s0 + j as isize);
        }
        for j in 0..n {
            prefix[j + 1] = prefix[j] + seg[j] * seg[j];
        }
        let e0 = prefix[w];
        rms.push((e0 / w as f64).sqrt());
        if e0 <= 1e-12 {
            f0.push(0.0);
            continue;
        }
        for (j, c) in a.iter_mut().enumerate() {
            *c = Complex::new(if j < w { seg[j] } else { 0.0 }, 0.0);
        }
        for (j, c) in b.iter_mut().enumerate() {
            *c = Complex::new(if j < n { seg[j] } else { 0.0 }, 0.0);
        }
        fwd.process(&mut a);
        fwd.process(&mut b);
        for (p, q) in a.iter_mut().zip(&b) {
            *p = p.conj() * q;
        }
        inv.process(&mut a);
        for (tau, dv) in d.iter_mut().enumerate() {
            let r_tau = a[tau].re / size as f64;
            let e_tau = prefix[tau + w] - prefix[tau];
            *dv = (e0 + e_tau - 2.0 * r_tau).max(0.0);
        }
        // Cumulative-mean-normalized difference, absolute threshold, local minimum.
        let mut cum = 0.0;
        let mut cmnd = vec![1.0f64; max_lag + 1];
        for tau in 1..=max_lag {
            cum += d[tau];
            cmnd[tau] = if cum > 0.0 {
                d[tau] * tau as f64 / cum
            } else {
                1.0
            };
        }
        let mut found = None;
        let mut tau = min_lag;
        while tau < max_lag {
            if cmnd[tau] < YIN_THRESHOLD {
                while tau + 1 < max_lag && cmnd[tau + 1] < cmnd[tau] {
                    tau += 1;
                }
                found = Some(tau);
                break;
            }
            tau += 1;
        }
        f0.push(match found {
            Some(t) => {
                let (y0, y1, y2) = (cmnd[t - 1], cmnd[t], cmnd[t + 1]);
                let den = y0 - 2.0 * y1 + y2;
                let shift = if den.abs() > 1e-12 {
                    (0.5 * (y0 - y2) / den).clamp(-0.5, 0.5)
                } else {
                    0.0
                };
                r / (t as f64 + shift)
            }
            None => 0.0,
        });
    }
    let max_rms = rms.iter().copied().fold(0.0, f64::max);
    let gate = max_rms * 10f64.powf(VOICED_GATE_DB / 20.0);
    let mut voiced: Vec<bool> = f0
        .iter()
        .zip(&rms)
        .map(|(f, r)| *f > 0.0 && *r >= gate)
        .collect();
    // Drop voiced runs shorter than 3 frames (isolated detections).
    let mut i = 0;
    while i < voiced.len() {
        if voiced[i] {
            let j = (i..voiced.len())
                .find(|&j| !voiced[j])
                .unwrap_or(voiced.len());
            if j - i < 3 {
                voiced[i..j].iter_mut().for_each(|v| *v = false);
            }
            i = j;
        } else {
            i += 1;
        }
    }
    // Median of 3 over voiced neighbours removes single-frame octave slips.
    let raw = f0.clone();
    for k in 1..f0.len().saturating_sub(1) {
        if voiced[k - 1] && voiced[k] && voiced[k + 1] {
            let mut t = [raw[k - 1], raw[k], raw[k + 1]];
            t.sort_by(f64::total_cmp);
            f0[k] = t[1];
        }
    }
    for (f, v) in f0.iter_mut().zip(&voiced) {
        if !*v {
            *f = 0.0;
        }
    }
    Analysis {
        hop,
        voiced,
        f0,
        rate: r,
    }
}

/// Pitch marks (position, local period) over the voiced runs: each at the largest sample within
/// a quarter period of one period after the previous.
fn pitch_marks(x: &[f32], an: &Analysis) -> Vec<(f64, f64)> {
    let mut marks = Vec::new();
    let n = an.voiced.len();
    let argmax = |lo: usize, hi: usize| -> usize {
        (lo..hi.min(x.len()))
            .max_by(|a, b| x[*a].total_cmp(&x[*b]))
            .unwrap_or(lo)
    };
    let mut k = 0;
    while k < n {
        if !an.voiced[k] {
            k += 1;
            continue;
        }
        let end_k = (k..n).find(|&j| !an.voiced[j]).unwrap_or(n);
        let s = (k * an.hop).saturating_sub(an.hop / 2);
        let e = ((end_k - 1) * an.hop + an.hop / 2).min(x.len());
        let period = |pos: f64| an.rate / an.f0_at(pos);
        let t0 = period(s as f64);
        let mut m = argmax(s, s + t0.ceil() as usize);
        while m < e {
            let t = period(m as f64);
            marks.push((m as f64, t));
            let guess = m as f64 + t;
            if guess >= e as f64 {
                break;
            }
            let q = (t / 4.0).max(1.0);
            let lo = ((guess - q).max(m as f64 + t / 2.0)).ceil() as usize;
            let hi = ((guess + q).floor() as usize + 1).min(e);
            if lo >= hi {
                break;
            }
            m = argmax(lo, hi);
        }
        k = end_k;
    }
    marks
}

/// Piecewise-linear map from output samples to source samples.
#[derive(Debug, Clone)]
struct TimeMap {
    /// (out start, out end, src start, src end).
    segs: Vec<(f64, f64, f64, f64)>,
    out_len: f64,
    /// Output span of the nucleus.
    nuc: (f64, f64),
    /// Output samples placed before `startSec` (`align: "nucleus"`).
    lean: f64,
}

impl TimeMap {
    fn src_at(&self, t: f64) -> f64 {
        for &(o0, o1, s0, s1) in &self.segs {
            if o1 - o0 <= 0.0 {
                continue;
            }
            if t < o1 {
                return s0 + (t - o0).max(0.0) / (o1 - o0) * (s1 - s0);
            }
        }
        self.segs.last().map_or(0.0, |s| s.3)
    }

    fn build(parts: &[(f64, f64)], nuc_index: Option<usize>, lean: f64) -> Self {
        // parts: (src length, out length) in order.
        let mut segs = Vec::new();
        let (mut o, mut s) = (0.0, 0.0);
        let mut nuc = (0.0, 0.0);
        for (i, &(sl, ol)) in parts.iter().enumerate() {
            if Some(i) == nuc_index {
                nuc = (o, o + ol);
            }
            segs.push((o, o + ol, s, s + sl));
            o += ol;
            s += sl;
        }
        if nuc_index.is_none() {
            nuc = (0.0, o);
        }
        TimeMap {
            segs,
            out_len: o,
            nuc,
            lean,
        }
    }
}

/// The time fit of a fragment of `len` samples into a slot of `slot` samples.
fn plan_time(
    mode: &str,
    align_nucleus: bool,
    len: f64,
    nucleus: Option<(f64, f64)>,
    slot: f64,
) -> TimeMap {
    let Some((n0, n1)) = nucleus else {
        return match mode {
            "natural" => TimeMap::build(&[(len, len)], None, 0.0),
            _ => TimeMap::build(&[(len, slot)], None, 0.0),
        };
    };
    let (onset, nuc, coda) = (n0, n1 - n0, len - n1);
    let lean = if align_nucleus { onset } else { 0.0 };
    match mode {
        "natural" => TimeMap::build(&[(onset, onset), (nuc, nuc), (coda, coda)], Some(1), lean),
        _ => {
            let avail = slot + lean - onset - coda;
            if avail >= MIN_NUCLEUS_SHARE * slot && nuc > 0.0 {
                if mode == "vowel" && nuc / avail > VOWEL_MAX_COMPRESSION {
                    let n_out = nuc / VOWEL_MAX_COMPRESSION;
                    return TimeMap::build(
                        &[(onset, onset), (nuc, n_out), (coda, coda)],
                        Some(1),
                        lean,
                    );
                }
                TimeMap::build(&[(onset, onset), (nuc, avail), (coda, coda)], Some(1), lean)
            } else if mode == "vowel" {
                // Deep compression: onset at the spoken rate, nucleus at most 2x, tail cut.
                TimeMap::build(
                    &[
                        (onset, onset),
                        (nuc, nuc / VOWEL_MAX_COMPRESSION),
                        (coda, coda),
                    ],
                    Some(1),
                    lean,
                )
            } else {
                // Uniform: the whole fragment scaled into the slot (and the lean with it).
                let k = (slot + lean) / len;
                TimeMap::build(
                    &[(onset, onset * k), (nuc, nuc * k), (coda, coda * k)],
                    Some(1),
                    if align_nucleus { onset * k } else { 0.0 },
                )
            }
        }
    }
}

/// Linear interpolation of `x` at `pos`, silent outside.
fn interp(x: &[f32], pos: f64) -> f64 {
    let i = pos.floor();
    let f = pos - i;
    let get = |k: f64| -> f64 {
        if k >= 0.0 && (k as usize) < x.len() {
            f64::from(x[k as usize])
        } else {
            0.0
        }
    };
    get(i) * (1.0 - f) + get(i + 1.0) * f
}

/// Overlap-add the Hann grain of `src` centred at `center` (half-length `half` source samples),
/// resampled by `warp`, centred at output `t`, times `scale`.
fn add_grain(out: &mut [f32], t: f64, src: &[f32], center: f64, half: f64, warp: f64, scale: f64) {
    let half_out = half / warp;
    let j0 = (t - half_out).ceil().max(0.0) as usize;
    let j1 = (t + half_out).floor();
    if j1 < 0.0 {
        return;
    }
    let j1 = (j1 as usize).min(out.len().saturating_sub(1));
    for (j, o) in out.iter_mut().enumerate().take(j1 + 1).skip(j0) {
        let off = (j as f64 - t) * warp;
        if off.abs() >= half {
            continue;
        }
        let w = 0.5 + 0.5 * (PI * off / half).cos();
        *o += (interp(src, center + off) * w * scale) as f32;
    }
}

/// A standard normal draw (Box-Muller).
fn normal(r: &mut SplitMix64) -> f64 {
    let u1 = 1.0 - r.unit();
    let u2 = r.unit();
    (-2.0 * u1.ln()).sqrt() * (2.0 * PI * u2).cos()
}

/// One Ornstein-Uhlenbeck step: time constant `tau` and stationary deviation `sigma`
/// (Gillespie, "Exact numerical simulation of the Ornstein-Uhlenbeck process", Phys. Rev. E 54,
/// 1996), clamped to `+-limit`.
fn ou(x: f64, dt: f64, tau: f64, sigma: f64, limit: f64, r: &mut SplitMix64) -> f64 {
    if sigma <= 0.0 {
        return 0.0;
    }
    let a = (-dt / tau).exp();
    (x * a + sigma * (1.0 - a * a).sqrt() * normal(r)).clamp(-limit, limit)
}

fn smoothstep(u: f64) -> f64 {
    let u = u.clamp(0.0, 1.0);
    u * u * (3.0 - 2.0 * u)
}

/// Per-syllable seeded offsets from `humanize`.
#[derive(Debug, Clone, Copy, Default)]
struct Human {
    pitch_semitones: f64,
    timing_s: f64,
    vib_rate_scale: f64,
    vib_depth_scale: f64,
}

/// The target pitch generator of one syllable.
struct PitchCtl<'a> {
    syl: &'a Syllable,
    rate: f64,
    nuc: (f64, f64),
    median_midi: f64,
    human: Human,
    cur: Option<f64>,
    jit: f64,
    drift: f64,
}

impl PitchCtl<'_> {
    /// The note (or melisma step) at output sample `t`.
    fn note_at(&self, t: f64) -> f64 {
        let Some(steps) = self.syl.pitches.as_ref().filter(|p| !p.is_empty()) else {
            return self.syl.midi;
        };
        let total: f64 = steps.iter().map(|s| s.dur_sec).sum();
        let span = (self.nuc.1 - self.nuc.0).max(1.0);
        let u = ((t - self.nuc.0) / span).clamp(0.0, 1.0) * total;
        let mut acc = 0.0;
        for s in steps {
            acc += s.dur_sec;
            if u < acc {
                return s.midi;
            }
        }
        steps.last().map_or(self.syl.midi, |s| s.midi)
    }

    /// Target MIDI pitch and loudness factor for the synthesis mark at output sample `t`
    /// (`dt` samples after the previous one), whose source contour reads `contour_midi`.
    fn next(&mut self, t: f64, dt: f64, contour_midi: f64, r: &mut SplitMix64) -> (f64, f64) {
        let s = self.syl;
        let note = self.note_at(t);
        let base = match s.pitch_mode.as_str() {
            "natural" => contour_midi + s.transpose_semitones,
            "contour" => note + s.contour_depth.max(0.0) * (contour_midi - self.median_midi),
            _ => note,
        } + self.human.pitch_semitones;
        let tn = (t - self.nuc.0) / self.rate;
        let first_note = self.note_at(self.nuc.0);
        let dev0 = if s.legato_from_midi >= 0.0 {
            s.legato_from_midi - first_note
        } else {
            -s.scoop_cents / 100.0
        };
        let dev = if dev0 != 0.0 {
            if s.scoop_ms > 0.0 {
                dev0 * (1.0 - smoothstep(tn * 1000.0 / s.scoop_ms))
            } else {
                0.0
            }
        } else {
            0.0
        };
        let target = base + dev;
        let cur = match (self.cur, s.retune_ms > 0.0) {
            (Some(c), true) => {
                let tau = s.retune_ms / 1000.0 * self.rate;
                c + (target - c) * (1.0 - (-dt / tau).exp())
            }
            _ => target,
        };
        self.cur = Some(cur);
        let jitter = s.jitter.clamp(0.0, 12.0);
        self.jit = ou(self.jit, dt, 0.05 * self.rate, jitter / 3.0, jitter, r);
        let drift = s.drift_cents.max(0.0) / 100.0;
        self.drift = ou(self.drift, dt, 1.0 * self.rate, drift / 2.0, drift, r);
        let (mut vib, mut amp) = (0.0, 1.0);
        if let Some(v) = &s.vibrato {
            let rate_hz = (v.rate_hz * self.human.vib_rate_scale).max(0.0);
            let depth = v.depth_cents.max(0.0) * self.human.vib_depth_scale / 100.0;
            let ms = tn * 1000.0;
            let ramp = if ms < v.onset_ms {
                0.0
            } else if v.rise_ms <= 0.0 {
                1.0
            } else {
                0.5 - 0.5 * (PI * ((ms - v.onset_ms) / v.rise_ms).min(1.0)).cos()
            };
            let ph = (2.0 * PI * rate_hz * tn + v.phase_deg.to_radians()).sin();
            vib = depth * ramp * ph;
            amp = 1.0 + v.amp_depth.clamp(0.0, 1.0) * ramp * ph;
        }
        (cur + self.jit + self.drift + vib, amp)
    }
}

/// `tilt` gain at `f` Hz, dB: `6 * tilt` dB per octave about 1 kHz, `tilt` clamped to
/// [-1, 1], the gain to +-18 dB.
pub fn tilt_db(tilt: f64, f: f64) -> f64 {
    (6.0 * tilt.clamp(-1.0, 1.0) * (f.max(20.0) / 1000.0).log2()).clamp(-18.0, 18.0)
}

/// Singer's-formant gain at `f` Hz, dB: up to +9 dB at 2.9 kHz, Gaussian in log frequency with a
/// 0.2-octave deviation, scaled by `amount` (clamped to [0, 1]).
pub fn singers_formant_db(amount: f64, f: f64) -> f64 {
    let o = (f.max(1.0) / 2900.0).log2() / 0.2;
    9.0 * amount.clamp(0.0, 1.0) * (-0.5 * o * o).exp()
}

/// STFT colour pass: breath lerp from `b0` to `b1` over the syllable, then the spectral gains.
fn colour(y: &mut [f32], rate: u32, b0: f64, b1: f64, tilt: f64, sf: f64, r: &mut SplitMix64) {
    let n = ((0.023 * f64::from(rate)) as usize).next_power_of_two();
    let hop = n / 4;
    let len = y.len();
    if len == 0 {
        return;
    }
    let win: Vec<f64> = (0..n)
        .map(|i| 0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos())
        .collect();
    let bin_hz = f64::from(rate) / n as f64;
    let gains: Vec<f64> = (0..=n / 2)
        .map(|k| {
            let f = k as f64 * bin_hz;
            10f64.powf((tilt_db(tilt, f) + singers_formant_db(sf, f)) / 20.0)
        })
        .collect();
    let smooth = ((400.0 / bin_hz).round() as usize).max(1);
    let mut planner = FftPlanner::<f64>::new();
    let fwd = planner.plan_fft_forward(n);
    let inv = planner.plan_fft_inverse(n);
    let mut acc = vec![0.0f64; len + 2 * n];
    let mut norm = vec![0.0f64; len + 2 * n];
    let mut buf = vec![Complex::new(0.0, 0.0); n];
    let mut start: isize = -(n as isize) + hop as isize;
    while start < len as isize {
        for (i, c) in buf.iter_mut().enumerate() {
            let idx = start + i as isize;
            let v = if idx >= 0 && (idx as usize) < len {
                f64::from(y[idx as usize])
            } else {
                0.0
            };
            *c = Complex::new(v * win[i], 0.0);
        }
        fwd.process(&mut buf);
        let centre = (start + n as isize / 2).clamp(0, len as isize) as f64 / len as f64;
        let b = (b0 + (b1 - b0) * centre).clamp(0.0, 1.0);
        if b > 0.0 {
            let mags: Vec<f64> = (0..=n / 2).map(|k| buf[k].norm()).collect();
            let env: Vec<f64> = (0..=n / 2)
                .map(|k| {
                    let lo = k.saturating_sub(smooth);
                    let hi = (k + smooth).min(n / 2);
                    mags[lo..=hi].iter().sum::<f64>() / (hi - lo + 1) as f64
                })
                .collect();
            let e_x: f64 = mags.iter().map(|m| m * m).sum();
            let e_n: f64 = env.iter().map(|m| m * m).sum();
            let k_n = if e_n > 0.0 { (e_x / e_n).sqrt() } else { 0.0 };
            for k in 0..=n / 2 {
                let ph = 2.0 * PI * r.unit();
                let noise = Complex::from_polar(env[k] * k_n, ph);
                buf[k] = buf[k] * (1.0 - b) + noise * b;
            }
        }
        for k in 0..=n / 2 {
            buf[k] *= gains[k];
        }
        // Keep the spectrum Hermitian so the frame stays real.
        buf[0].im = 0.0;
        buf[n / 2].im = 0.0;
        for k in 1..n / 2 {
            buf[n - k] = buf[k].conj();
        }
        inv.process(&mut buf);
        for i in 0..n {
            let idx = start + i as isize + n as isize;
            if idx >= 0 && (idx as usize) < acc.len() {
                acc[idx as usize] += buf[i].re / n as f64 * win[i];
                norm[idx as usize] += win[i] * win[i];
            }
        }
        start += hop as isize;
    }
    for (i, v) in y.iter_mut().enumerate() {
        let nrm = norm[i + n];
        *v = if nrm > 1e-9 {
            (acc[i + n] / nrm) as f32
        } else {
            0.0
        };
    }
}

/// `envelope` gain at fraction `u` of the syllable, `t` seconds in.
fn envelope_gain(kind: &str, u: f64, t: f64) -> f64 {
    match kind {
        "swell" => 0.3 + 0.7 * (0.5 * PI * u).sin(),
        "fall" => 1.0 - 0.7 * (0.5 * PI * u).sin(),
        "accent" => 1.0 + (-t / 0.06).exp(),
        _ => 1.0,
    }
}

/// Edge fades, `envelope`, then `gain`.
fn shape(y: &mut [f32], rate: f64, envelope: &str, gain: f64) {
    let len = y.len();
    let fade = ((EDGE_FADE_S * rate) as usize).min(len / 2).max(1);
    for (j, v) in y.iter_mut().enumerate() {
        let edge = (j.min(len - 1 - j) as f64 / fade as f64).min(1.0);
        let e = 0.5 - 0.5 * (PI * edge).cos();
        let u = j as f64 / len.max(1) as f64;
        let g = e * envelope_gain(envelope, u, j as f64 / rate) * gain;
        *v = (f64::from(*v) * g) as f32;
    }
}

/// Piece `seg.index` of `seg.count` of a whole-word utterance, cut at the longest interior
/// unvoiced gaps (equal-time splits of the longest pieces when there are too few gaps).
fn slice_segment(x: &[f32], seg: Segment, rate: u32) -> Vec<f32> {
    let x = trim(x, rate);
    if seg.count <= 1 || x.is_empty() {
        return x;
    }
    let an = analyze(&x, rate);
    let n = an.voiced.len();
    let first = an.voiced.iter().position(|v| *v).unwrap_or(0);
    let last = an.voiced.iter().rposition(|v| *v).unwrap_or(0);
    let mut gaps: Vec<(usize, usize)> = Vec::new(); // (start frame, length)
    let mut k = first;
    while k <= last && k < n {
        if !an.voiced[k] {
            let e = (k..n).find(|&j| an.voiced[j]).unwrap_or(n);
            gaps.push((k, e - k));
            k = e;
        } else {
            k += 1;
        }
    }
    gaps.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    gaps.truncate(seg.count - 1);
    let mut cuts: Vec<usize> = gaps
        .iter()
        .map(|(s, l)| ((2 * s + l) * an.hop / 2).min(x.len()))
        .collect();
    cuts.push(0);
    cuts.push(x.len());
    cuts.sort_unstable();
    while cuts.len() < seg.count + 1 {
        let (i, _) = cuts
            .windows(2)
            .enumerate()
            .max_by_key(|(_, w)| w[1] - w[0])
            .expect("two cuts");
        let mid = (cuts[i] + cuts[i + 1]) / 2;
        cuts.insert(i + 1, mid);
    }
    trim(&x[cuts[seg.index]..cuts[seg.index + 1]], rate)
}

/// Render the line.
pub fn render(spec: &Spec) -> Result<Rendered, VoxError> {
    let rate = spec.sample_rate;
    let r = f64::from(rate);
    let total = (spec.duration_sec * r).round() as usize;
    let mut out = vec![0.0f32; total];
    let mut unvoiced = Vec::new();
    let mut cache: HashMap<&str, Rc<Vec<f32>>> = HashMap::new();
    let h = spec.humanize.clone();
    let seed_base = h.as_ref().map_or(1.0, |h| h.seed) as i64 as u64;
    for (i, syl) in spec.syllables.iter().enumerate() {
        let src = match cache.get(syl.wav.as_str()) {
            Some(s) => Rc::clone(s),
            None => {
                let s = Rc::new(load(&syl.wav, rate).map_err(|e| VoxError {
                    code: e.code,
                    message: format!("syllables[{i}]: {}", e.message),
                })?);
                cache.insert(syl.wav.as_str(), Rc::clone(&s));
                s
            }
        };
        let mut rng = SplitMix64(seed_base ^ (i as u64 + 1).wrapping_mul(0xD1B5_4A32_D192_ED03));
        // Fixed draw order: timing, pitch, vibrato rate, vibrato depth.
        let mut sym = || 2.0 * rng.unit() - 1.0;
        let (ut, up, ur, ud) = (sym(), sym(), sym(), sym());
        let human = match &h {
            Some(h) => Human {
                timing_s: ut * h.timing_ms.max(0.0) / 1000.0,
                pitch_semitones: up * h.pitch_cents.max(0.0) / 100.0,
                vib_rate_scale: 1.0 + 0.1 * h.vibrato_jitter.max(0.0) * ur,
                vib_depth_scale: 1.0 + 0.25 * h.vibrato_jitter.max(0.0) * ud,
            },
            None => Human {
                vib_rate_scale: 1.0,
                vib_depth_scale: 1.0,
                ..Human::default()
            },
        };
        let mut frag = match syl.wav_segment {
            Some(seg) => slice_segment(&src, seg, rate),
            None => trim(&src, rate),
        };
        if syl.reverse {
            frag.reverse();
        }
        let slot = syl.dur_sec * r;
        let inhale = syl.kind == "inhale";
        if frag.is_empty() {
            if !inhale {
                unvoiced.push(i);
            }
            continue;
        }
        let (mut y, lean) = if inhale {
            let mut y = frag;
            y.truncate(slot.round() as usize);
            (y, 0.0)
        } else {
            let (y, lean, voiced) = sing(&frag, rate, syl, human, slot, &mut rng);
            if !voiced {
                unvoiced.push(i);
            }
            (y, lean)
        };
        let b0 = syl.breath.clamp(0.0, 1.0) + syl.breathiness.map_or(0.0, |b| b[0]);
        let b1 = syl.breath.clamp(0.0, 1.0) + syl.breathiness.map_or(0.0, |b| b[1]);
        if !inhale && (b0 > 0.0 || b1 > 0.0 || syl.tilt != 0.0 || syl.singers_formant > 0.0) {
            colour(
                &mut y,
                rate,
                b0,
                b1,
                syl.tilt,
                syl.singers_formant,
                &mut rng,
            );
        }
        if y.is_empty() {
            continue;
        }
        shape(&mut y, r, &syl.envelope, syl.gain.clamp(0.0, 4.0));
        let at = ((syl.start_sec + human.timing_s) * r - lean).round() as isize;
        for (j, v) in y.iter().enumerate() {
            let idx = at + j as isize;
            if idx >= 0 && (idx as usize) < total {
                out[idx as usize] += *v;
            }
        }
    }
    let peak = out.iter().fold(0.0f32, |m, v| m.max(v.abs()));
    if peak > 0.0 {
        let k = OUTPUT_PEAK / peak;
        out.iter_mut().for_each(|v| *v *= k);
    }
    Ok(Rendered {
        samples: out,
        unvoiced,
    })
}

/// Pitch and time one syllable fragment: the samples, the lean (samples before `startSec`)
/// and whether it carried pitch.
fn sing(
    frag: &[f32],
    rate: u32,
    syl: &Syllable,
    human: Human,
    slot: f64,
    rng: &mut SplitMix64,
) -> (Vec<f32>, f64, bool) {
    let r = f64::from(rate);
    let an = analyze(frag, rate);
    let voiced = an.voiced_count() >= 3;
    let marks = if voiced {
        pitch_marks(frag, &an)
    } else {
        Vec::new()
    };
    let len = frag.len() as f64;
    let nucleus = if voiced {
        an.nucleus(frag.len()).map(|(a, b)| (a as f64, b as f64))
    } else {
        None
    };
    let map = plan_time(&syl.time_mode, syl.align == "nucleus", len, nucleus, slot);
    let limit = (map.lean + slot).max(0.0);
    let out_len = map.out_len.min(limit).round() as usize;
    let mut y = vec![0.0f32; out_len];
    let warp = syl.formant_warp.clamp(0.25, 4.0);
    let mut ctl = PitchCtl {
        syl,
        rate: r,
        nuc: map.nuc,
        median_midi: an.median_midi(),
        human,
        cur: None,
        jit: 0.0,
        drift: 0.0,
    };
    let ugrain = (UNVOICED_GRAIN_S * r).max(2.0);
    let mut t = 0.0;
    let mut dt = 0.0;
    while t < out_len as f64 {
        let ts = map.src_at(t);
        let mark = if voiced && an.voiced_at(ts) {
            nearest_mark(&marks, ts)
        } else {
            None
        };
        if let Some((pos, ta)) = mark {
            let (midi, amp) = ctl.next(t, dt, hz_midi(an.f0_at(ts)), rng);
            let p = r / midi_hz(midi).clamp(40.0, 2000.0);
            add_grain(&mut y, t, frag, pos, ta, warp, p * warp / ta * amp);
            dt = p;
        } else {
            let centre = (ts + (rng.unit() - 0.5) * ugrain).clamp(0.0, len - 1.0);
            add_grain(&mut y, t, frag, centre, ugrain, 1.0, 1.0);
            dt = ugrain;
        }
        t += dt;
    }
    (y, map.lean.min(limit), voiced)
}

/// The pitch mark nearest `pos`, if within one and a half of its periods.
fn nearest_mark(marks: &[(f64, f64)], pos: f64) -> Option<(f64, f64)> {
    if marks.is_empty() {
        return None;
    }
    let i = marks.partition_point(|m| m.0 < pos);
    let cand = [i.checked_sub(1), (i < marks.len()).then_some(i)];
    cand.iter()
        .flatten()
        .map(|&k| marks[k])
        .min_by(|a, b| (a.0 - pos).abs().total_cmp(&(b.0 - pos).abs()))
        .filter(|m| (m.0 - pos).abs() <= 1.5 * m.1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buzz(rate: u32, hz: f64, secs: f64) -> Vec<f32> {
        let n = (secs * f64::from(rate)) as usize;
        (0..n)
            .map(|i| {
                let t = i as f64 / f64::from(rate);
                (1..12)
                    .map(|k| (2.0 * PI * hz * k as f64 * t).sin() / k as f64)
                    .sum::<f64>() as f32
                    * 0.3
            })
            .collect()
    }

    #[test]
    fn yin_finds_the_pitch_of_a_buzz() {
        let x = buzz(44_100, 150.0, 0.3);
        let an = analyze(&x, 44_100);
        assert!(an.voiced_count() > 40);
        let mid = an.f0[an.f0.len() / 2];
        assert!((mid - 150.0).abs() < 1.0, "{mid}");
    }

    #[test]
    fn noise_is_unvoiced() {
        let mut r = SplitMix64(3);
        let x: Vec<f32> = (0..13_000).map(|_| (r.unit() - 0.5) as f32).collect();
        assert!(analyze(&x, 44_100).voiced_count() < 3);
    }

    #[test]
    fn fill_keeps_consonants_and_stretches_the_nucleus() {
        let m = plan_time("fill", false, 1000.0, Some((100.0, 900.0)), 2000.0);
        assert_eq!(m.out_len, 2000.0);
        assert_eq!(m.nuc, (100.0, 1900.0));
        assert_eq!(m.src_at(50.0), 50.0);
        assert_eq!(m.src_at(1950.0), 950.0);
        // Too little room: uniform.
        let u = plan_time("fill", false, 1000.0, Some((400.0, 600.0)), 500.0);
        assert_eq!(u.out_len, 500.0);
        assert!((u.src_at(250.0) - 500.0).abs() < 1e-9);
        // Nucleus alignment leans the onset in.
        let a = plan_time("fill", true, 1000.0, Some((100.0, 900.0)), 2000.0);
        assert_eq!(a.lean, 100.0);
        assert_eq!(a.out_len, 2100.0);
        // vowel caps the nucleus compression.
        let v = plan_time("vowel", false, 1000.0, Some((100.0, 900.0)), 300.0);
        assert_eq!(v.nuc.1 - v.nuc.0, 400.0);
    }

    #[test]
    fn tilt_and_singers_formant_shapes() {
        assert_eq!(tilt_db(1.0, 1000.0), 0.0);
        assert!((tilt_db(1.0, 2000.0) - 6.0).abs() < 1e-9);
        assert!((tilt_db(-1.0, 2000.0) + 6.0).abs() < 1e-9);
        assert_eq!(tilt_db(5.0, 1e6), 18.0);
        assert!((singers_formant_db(1.0, 2900.0) - 9.0).abs() < 1e-9);
        assert!(singers_formant_db(1.0, 500.0) < 0.01);
    }
}
