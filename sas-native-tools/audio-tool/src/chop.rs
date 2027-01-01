//! The chop family: `trim`, `trim-range`, `filter-sweep`, `tape-stop` and `echo`.
//!
//! Every command reads a WAV (see [`crate::audio`]) and writes a WAV with the input's sample
//! rate and channel count as 32-bit float. The app never states the output format of these
//! commands (census §6 open question 5); it reads `trim` output back with its own canonical
//! RIFF reader, which a hound float WAV satisfies.
//!
//! The DSP here works on interleaved `f32` frames held in memory: the effect inputs are one
//! scene's worth of audio (2-16 bars, the app keeps a `trim` chunk at 28 s or less), and
//! `trim-range` keeps only the frames inside its range while decoding.

use std::f64::consts::PI;
use std::path::Path;

use crate::audio::{self, DecodeError};
use crate::{onset, tempo};

/// Interleaved audio.
#[derive(Debug, Clone, PartialEq)]
pub struct Buffer {
    pub sample_rate: u32,
    pub channels: usize,
    /// Interleaved samples, `frames() * channels` long.
    pub data: Vec<f32>,
}

impl Buffer {
    pub fn frames(&self) -> usize {
        self.data.len() / self.channels.max(1)
    }
}

/// Decode the whole file.
pub fn read(path: &Path) -> Result<Buffer, DecodeError> {
    read_range(path, 0, usize::MAX)
}

/// Decode only frames `start .. start + len` (clamped to the file).
pub fn read_range(path: &Path, start: usize, len: usize) -> Result<Buffer, DecodeError> {
    let end = start.saturating_add(len);
    let ((data, _), info) = audio::decode(
        path,
        |_, _| (Vec::new(), 0usize),
        |(d, i): &mut (Vec<f32>, usize), f| {
            if *i >= start && *i < end {
                d.extend_from_slice(f);
            }
            *i += 1;
        },
    )?;
    Ok(Buffer {
        sample_rate: info.sample_rate,
        channels: info.channels,
        data,
    })
}

/// Write `buf` as a 32-bit float WAV with its own rate and channel count.
pub fn write(path: &Path, buf: &Buffer) -> Result<(), String> {
    let spec = hound::WavSpec {
        channels: u16::try_from(buf.channels).map_err(|_| "too many channels".to_string())?,
        sample_rate: buf.sample_rate,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };
    let fail = |e: hound::Error| format!("Could not write WAV {}: {e}", path.display());
    let mut w = hound::WavWriter::create(path, spec).map_err(fail)?;
    for s in &buf.data {
        w.write_sample(*s).map_err(fail)?;
    }
    w.finalize().map_err(fail)
}

/// Samples per beat at `bpm`, as an exact real number.
pub fn samples_per_beat(bpm: f64, rate: u32) -> f64 {
    60.0 / bpm * f64::from(rate)
}

/// Frame count of `beats` beats at `bpm`: `round(beats * 60 / bpm * rate)`.
pub fn beats_to_frames(beats: f64, bpm: f64, rate: u32) -> usize {
    (beats * samples_per_beat(bpm, rate)).round().max(0.0) as usize
}

/// Frames `start .. start + len` of `buf`, padded with silence past its end.
pub fn slice_padded(buf: &Buffer, start: usize, len: usize) -> Buffer {
    let ch = buf.channels;
    let mut data = vec![0.0f32; len * ch];
    let have = buf.frames().saturating_sub(start).min(len);
    data[..have * ch].copy_from_slice(&buf.data[start * ch..(start + have) * ch]);
    Buffer {
        sample_rate: buf.sample_rate,
        channels: ch,
        data,
    }
}

/// Reverse the frame order (channels stay together).
pub fn reverse(buf: &mut Buffer) {
    let ch = buf.channels;
    let n = buf.frames();
    for i in 0..n / 2 {
        let j = n - 1 - i;
        for c in 0..ch {
            buf.data.swap(i * ch + c, j * ch + c);
        }
    }
}

/// Stutter: the first `floor(frames / repeats)` frames, repeated `repeats` times; the few
/// frames left over (fewer than `repeats`) are silence, so the length is unchanged.
pub fn stutter(buf: &mut Buffer, repeats: usize) {
    if repeats <= 1 {
        return;
    }
    let ch = buf.channels;
    let n = buf.frames();
    let piece = n / repeats;
    let head: Vec<f32> = buf.data[..piece * ch].to_vec();
    for k in 1..repeats {
        buf.data[k * piece * ch..(k + 1) * piece * ch].copy_from_slice(&head);
    }
    for s in &mut buf.data[repeats * piece * ch..] {
        *s = 0.0;
    }
}

/// What `trim` found and cut.
#[derive(Debug, Clone, PartialEq)]
pub struct TrimPlan {
    pub detected_bpm: f64,
    /// The downbeat in the input, in frames.
    pub input_start_sample: usize,
    /// Frames to cut: `round(bars * meter * 60 / bpm * rate)`.
    pub length: usize,
    /// Beat positions in the output (frames from its start); the first is the downbeat, 0.
    pub output_beats: Vec<usize>,
    /// The same beats in the input, up to its last frame: the app draws them as snap targets
    /// over the un-trimmed waveform, so a beat of the silent padding (a short input) has no
    /// place there and is left out.
    pub input_beats: Vec<usize>,
}

/// Plan a bar-aligned trim of `buf` to `bars` bars of `meter` beats at `bpm`.
///
/// Downbeat: the onset detector of `onset` (spectral flux, [`tempo::OnsetEnvelope`] +
/// [`onset::pick_peaks`]) lists the attacks; the downbeat is the FIRST attack whose strength is
/// at least half the strongest one, so a faint lead-in noise does not start the cut. The attack
/// sample is the detector's attack estimate (3/4 into the peak frame, see
/// [`onset::attack_sample`]), rounded to a sample. A sound that stops dead (a hum cut off at
/// the file's end) is an onset for the detector too, but not an attack: see [`starts_sound`].
/// With no attack, the downbeat is frame 0. The cut then starts there and lasts exactly `bars * meter` beats at the
/// REQUESTED bpm (the app tiles the chunk on its own grid); if the input ends first the cut is
/// padded with silence, so the length is always exact. `detected_bpm` is the `analyze` tempo
/// estimate, reported for the app's cue logic, not used for the cut.
pub fn plan_trim(buf: &Buffer, bpm: f64, bars: u32, meter: u32) -> TrimPlan {
    let mut env = tempo::OnsetEnvelope::new(buf.sample_rate);
    for f in buf.data.chunks_exact(buf.channels) {
        env.push(audio::mono_of(f));
    }
    let (hop, frame_len) = (env.hop(), env.frame_len());
    let (env, frame_rate) = env.finish();
    let duration = buf.frames() as f64 / f64::from(buf.sample_rate);
    let detected_bpm = tempo::estimate_bpm(&env, frame_rate, duration);
    let beats = bars * meter;
    let spb = samples_per_beat(bpm, buf.sample_rate);
    let attacks: Vec<(usize, f64)> = onset::pick_peaks(&env, frame_rate)
        .iter()
        .map(|o| {
            let attack = onset::attack_sample(o.frame, hop, frame_len);
            let at = (attack.round() as usize).min(buf.frames().saturating_sub(1));
            (at, o.strength)
        })
        .filter(|(at, _)| starts_sound(buf, *at, spb.round() as usize))
        .collect();
    let strongest = attacks.iter().map(|a| a.1).fold(0.0f64, f64::max);
    let start = attacks
        .iter()
        .find(|a| a.1 >= 0.5 * strongest)
        .map_or(0, |a| a.0);
    let length = beats_to_frames(f64::from(beats), bpm, buf.sample_rate);
    let output_beats: Vec<usize> = (0..beats)
        .map(|k| (f64::from(k) * spb).round() as usize)
        .collect();
    let input_beats = output_beats
        .iter()
        .map(|b| b + start)
        .filter(|b| *b < buf.frames())
        .collect();
    TrimPlan {
        detected_bpm,
        input_start_sample: start,
        length,
        output_beats,
        input_beats,
    }
}

/// Whether sound goes on after the onset at `at`: the `span` frames after it hold at least a
/// tenth (-10 dB) of the energy of the `span` frames before it. Frames past the input's end are
/// silence. An attack adds sound; where a sound stops, next to nothing follows, and a cut that
/// starts there would be a loop of silence.
fn starts_sound(buf: &Buffer, at: usize, span: usize) -> bool {
    let energy = |from: usize, to: usize| -> f64 {
        buf.data[from * buf.channels..to.min(buf.frames()) * buf.channels]
            .iter()
            .map(|s| f64::from(*s).powi(2))
            .sum()
    };
    energy(at, at + span) >= 0.1 * energy(at.saturating_sub(span), at)
}

/// Time-varying highpass sweep: an RBJ Audio EQ Cookbook highpass biquad (Q = 1/sqrt 2,
/// Butterworth) whose cutoff moves exponentially from `start_hz` at the first frame to `end_hz`
/// at the last: `f(t) = start * (end / start)^(t / (N - 1))`. Coefficients are recomputed every
/// [`SWEEP_BLOCK`] frames; the filter runs in transposed direct form II per channel.
///
/// Source: R. Bristow-Johnson, "Cookbook formulae for audio EQ biquad filter coefficients"
/// (W3C Audio EQ Cookbook), HPF.
pub fn filter_sweep_highpass(buf: &mut Buffer, start_hz: f64, end_hz: f64) {
    let ch = buf.channels;
    let n = buf.frames();
    let fs = f64::from(buf.sample_rate);
    let nyq_cap = 0.45 * fs;
    let mut state = vec![[0.0f64; 2]; ch];
    let mut coef = [0.0f64; 5];
    for i in 0..n {
        if i % SWEEP_BLOCK == 0 {
            let t = if n > 1 {
                i as f64 / (n - 1) as f64
            } else {
                0.0
            };
            let f = (start_hz * (end_hz / start_hz).powf(t)).clamp(1.0, nyq_cap);
            coef = rbj_highpass(f, fs, std::f64::consts::FRAC_1_SQRT_2);
        }
        let [b0, b1, b2, a1, a2] = coef;
        for (c, st) in state.iter_mut().enumerate() {
            let x = f64::from(buf.data[i * ch + c]);
            let y = b0 * x + st[0];
            st[0] = b1 * x - a1 * y + st[1];
            st[1] = b2 * x - a2 * y;
            buf.data[i * ch + c] = y as f32;
        }
    }
}

/// Frames between coefficient updates of the sweep.
pub const SWEEP_BLOCK: usize = 16;

/// RBJ cookbook highpass, normalised by a0: `[b0, b1, b2, a1, a2]`.
pub fn rbj_highpass(f: f64, fs: f64, q: f64) -> [f64; 5] {
    let w0 = 2.0 * PI * f / fs;
    let (sin, cos) = w0.sin_cos();
    let alpha = sin / (2.0 * q);
    let a0 = 1.0 + alpha;
    [
        (1.0 + cos) / 2.0 / a0,
        -(1.0 + cos) / a0,
        (1.0 + cos) / 2.0 / a0,
        -2.0 * cos / a0,
        (1.0 - alpha) / a0,
    ]
}

/// Tape stop / start: variable-rate playback with a linear speed ramp over `span` frames
/// (clamped to the input), read with linear interpolation between neighbouring frames.
///
/// - stop collapses the FINAL span (the app's caller, `sample-effect-render.ts`: "stop
///   collapses the final span (out-fades), start winds up the head (in-fades)"): normal speed
///   up to `t0 = N - S`, then speed `v = 1 - u / S` with `u = t - t0`, so the read position is
///   `p = t0 + u - u^2 / (2S)`; the tape halts exactly at the last frame.
/// - start: speed `v(t) = t / S`, `p(t) = t^2 / (2S)`, then normal speed from `p = S / 2`.
///
/// The output has the input's length. Pitch is proportional to the speed, so it falls
/// monotonically (stop) or rises monotonically (start) across the span.
pub fn tape(buf: &Buffer, stop: bool, span_frames: usize) -> Buffer {
    let ch = buf.channels;
    let n = buf.frames();
    let s = span_frames.clamp(1, n.max(1)) as f64;
    let mut out = vec![0.0f32; n * ch];
    for t in 0..n {
        let tf = t as f64;
        let p = if stop {
            let t0 = n as f64 - s;
            if tf < t0 {
                tf
            } else {
                let u = tf - t0;
                t0 + u - u * u / (2.0 * s)
            }
        } else if tf < s {
            tf * tf / (2.0 * s)
        } else {
            s / 2.0 + (tf - s)
        };
        let i0 = p.floor() as usize;
        let frac = (p - i0 as f64) as f32;
        if i0 >= n {
            continue;
        }
        let i1 = (i0 + 1).min(n - 1);
        for c in 0..ch {
            let a = buf.data[i0 * ch + c];
            let b = buf.data[i1 * ch + c];
            out[t * ch + c] = a + (b - a) * frac;
        }
    }
    Buffer {
        sample_rate: buf.sample_rate,
        channels: ch,
        data: out,
    }
}

/// Feedback echo: a delay line of `delay` frames whose output is fed back at `feedback`.
/// The wet signal is `w[n] = x[n - D] + feedback * w[n - D]`, so an impulse gives echoes at
/// `k * D` (k >= 1) with amplitude `feedback^(k-1)`; the output is `x + mix * w`: the dry
/// signal stays at full level and `mix` scales only the echoes (a send, not a wet/dry
/// crossfade). That is the shipped sound the Loops "delay" transition was voiced on (T4 parity,
/// mac-a ruling: users must not hear a change), measured on the previous tool with impulses at
/// mix 0 / 0.25 / 0.5 / 0.75 / 1: dry tap 1.0 at every mix, first echo = mix. Nothing is
/// clamped, so overs survive in the float output. The output is the input's length plus `tail`
/// frames (the input read as silence past its end) so the echoes can ring out.
pub fn echo(buf: &Buffer, delay: usize, feedback: f32, mix: f32, tail: usize) -> Buffer {
    let ch = buf.channels;
    let n = buf.frames() + tail;
    let d = delay.max(1);
    let mut wet = vec![0.0f32; n * ch];
    let mut out = vec![0.0f32; n * ch];
    let x = |i: usize, c: usize| buf.data.get(i * ch + c).copied().unwrap_or(0.0);
    for i in 0..n {
        for c in 0..ch {
            let w = if i >= d {
                x(i - d, c) + feedback * wet[(i - d) * ch + c]
            } else {
                0.0
            };
            wet[i * ch + c] = w;
            out[i * ch + c] = x(i, c) + mix * w;
        }
    }
    Buffer {
        sample_rate: buf.sample_rate,
        channels: ch,
        data: out,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mono(data: Vec<f32>) -> Buffer {
        Buffer {
            sample_rate: 1000,
            channels: 1,
            data,
        }
    }

    #[test]
    fn stutter_keeps_length_and_pads_remainder() {
        let mut b = mono((1..=10).map(|v| v as f32).collect());
        stutter(&mut b, 3);
        assert_eq!(b.data, vec![1., 2., 3., 1., 2., 3., 1., 2., 3., 0.]);
    }

    #[test]
    fn reverse_keeps_channels_together() {
        let mut b = Buffer {
            sample_rate: 1000,
            channels: 2,
            data: vec![1., -1., 2., -2., 3., -3.],
        };
        reverse(&mut b);
        assert_eq!(b.data, vec![3., -3., 2., -2., 1., -1.]);
    }

    #[test]
    fn echo_taps() {
        let mut x = vec![0.0; 50];
        x[0] = 1.0;
        let y = echo(&mono(x), 10, 0.5, 0.5, 0);
        assert_eq!(y.data[0], 1.0);
        assert_eq!(y.data[10], 0.5);
        assert_eq!(y.data[20], 0.25);
        assert_eq!(y.data[30], 0.125);
        assert_eq!(y.data[5], 0.0);
    }

    #[test]
    fn slice_pads_past_end() {
        let b = mono(vec![1., 2., 3.]);
        assert_eq!(slice_padded(&b, 1, 4).data, vec![2., 3., 0., 0.]);
    }
}
