//! `vox` (census §3.15): syllables synthesized here (a band-limited glottal buzz through three
//! formant resonators, with a noise-burst onset) are forced onto notes. Pitch, placement,
//! duration, formants, vibrato and the colour knobs are measured on the output with
//! measurements written here (autocorrelation pitch, RMS envelopes, spectral centroid); errors
//! come back as JSON on stdout.

mod common;
use common::*;

use std::f64::consts::PI;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

const RATE: u32 = 44_100;

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

struct Lcg(u64);

impl Lcg {
    fn next(&mut self) -> f64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 11) as f64 / (1u64 << 53) as f64 - 0.5
    }
}

/// Two-pole resonator cascade (formants at 700, 1220, 2600 Hz).
fn formants(x: &[f64]) -> Vec<f64> {
    let mut y = x.to_vec();
    for (f, bw) in [(700.0, 90.0), (1220.0, 110.0), (2600.0, 160.0)] {
        let r: f64 = (-PI * bw / f64::from(RATE)).exp();
        let c = 2.0 * r * (2.0 * PI * f / f64::from(RATE)).cos();
        let (mut y1, mut y2) = (0.0, 0.0);
        for v in y.iter_mut() {
            let o = *v + c * y1 - r * r * y2;
            y2 = y1;
            y1 = o;
            *v = o;
        }
    }
    y
}

/// A voiced buzz gliding from `f0a` to `f0b` Hz over `secs`, harmonics to 4 kHz at 1/k.
fn buzz(f0a: f64, f0b: f64, secs: f64) -> Vec<f64> {
    let n = (secs * f64::from(RATE)) as usize;
    let mut ph = 0.0f64;
    (0..n)
        .map(|i| {
            let f0 = f0a + (f0b - f0a) * i as f64 / n as f64;
            ph += f0 / f64::from(RATE);
            let kmax = (4000.0 / f0) as usize;
            (1..=kmax)
                .map(|k| (2.0 * PI * k as f64 * ph).sin() / k as f64)
                .sum::<f64>()
        })
        .collect()
}

fn zeros(secs: f64) -> Vec<f64> {
    vec![0.0; (secs * f64::from(RATE)) as usize]
}

fn noise(secs: f64, seed: u64) -> Vec<f64> {
    let mut r = Lcg(seed);
    (0..(secs * f64::from(RATE)) as usize)
        .map(|_| r.next())
        .collect()
}

fn write_syllable(name: &str, x: &[f64]) -> PathBuf {
    let peak = x.iter().fold(0.0f64, |m, v| m.max(v.abs()));
    let v: Vec<f32> = x.iter().map(|v| (0.5 * v / peak) as f32).collect();
    write_i16(name, RATE, &[v])
}

/// The standard test syllable: 50 ms silence, a 30 ms noise burst, `voiced` s of voiced buzz
/// (formant-filtered, decaying over its last 80 ms), 50 ms silence.
fn syllable(name: &str, f0a: f64, f0b: f64, voiced: f64) -> PathBuf {
    let mut x = zeros(0.05);
    x.extend(noise(0.03, 9).iter().map(|v| v * 0.6));
    let mut v = formants(&buzz(f0a, f0b, voiced));
    let pk = v.iter().fold(0.0f64, |m, s| m.max(s.abs()));
    let tail = (0.08 * f64::from(RATE)) as usize;
    let n = v.len();
    for (i, s) in v.iter_mut().enumerate() {
        *s /= pk;
        if i + tail > n {
            *s *= (n - i) as f64 / tail as f64;
        }
    }
    x.extend(v);
    x.extend(zeros(0.05));
    write_syllable(name, &x)
}

fn syl(wav: &Path, midi: f64, start: f64, dur: f64) -> Value {
    json!({
        "wav": s(wav), "midi": midi, "startSec": start, "durSec": dur,
        "formantWarp": 1, "breath": 0, "jitter": 0, "pitchMode": "lock", "contourDepth": 1,
        "transposeSemitones": 0, "timeMode": "fill", "gain": 1, "reverse": false,
        "kind": "syllable", "retuneMs": 0, "scoopCents": 0, "scoopMs": 120,
        "legatoFromMidi": -1, "driftCents": 0, "envelope": "none", "align": "start",
        "singersFormant": 0, "tilt": 0
    })
}

fn spec(duration: f64, syllables: Vec<Value>) -> Value {
    json!({"specVersion": 3, "sampleRate": RATE, "durationSec": duration, "syllables": syllables})
}

struct Vox {
    line: String,
    v: Value,
    spec: hound::WavSpec,
    y: Vec<f64>,
    bytes: Vec<u8>,
}

fn vox(spec: &Value) -> Vox {
    let sp = scratch("spec.json");
    std::fs::write(&sp, serde_json::to_string(spec).unwrap()).unwrap();
    let o = scratch("vox.wav");
    let r = run(&["vox", "--spec", s(&sp), "--output", s(&o)]);
    assert_eq!(r.code, 0, "vox failed: {}", r.stdout);
    assert!(r.stderr.is_empty(), "stderr: {}", r.stderr);
    assert_eq!(r.stdout.trim().lines().count(), 1);
    let line = r.stdout.trim().to_string();
    let v = serde_json::from_str(&line).unwrap();
    let mut rd = hound::WavReader::open(&o).unwrap();
    let spec = rd.spec();
    let y = rd.samples::<f32>().map(|v| f64::from(v.unwrap())).collect();
    let bytes = std::fs::read(&o).unwrap();
    let _ = std::fs::remove_file(&o);
    Vox {
        line,
        v,
        spec,
        y,
        bytes,
    }
}

fn idx(t: f64) -> usize {
    (t * f64::from(RATE)).round() as usize
}

/// Autocorrelation pitch of `y[from..from+len]`: the first lag whose normalized correlation is
/// within 0.9 of the best between 70 and 1000 Hz, parabolically refined.
fn pitch(y: &[f64], at: f64, win: f64) -> f64 {
    let a = idx(at);
    let n = idx(win);
    let x = &y[a..a + n];
    let lo = (f64::from(RATE) / 1000.0) as usize;
    let hi = (f64::from(RATE) / 70.0) as usize;
    let m = n - hi - 1;
    let corr: Vec<f64> = (0..=hi + 1)
        .map(|l| {
            if l < lo {
                return 0.0;
            }
            let (mut xy, mut xx, mut yy) = (0.0, 0.0, 0.0);
            for i in 0..m {
                xy += x[i] * x[i + l];
                xx += x[i] * x[i];
                yy += x[i + l] * x[i + l];
            }
            xy / (xx * yy).sqrt().max(1e-12)
        })
        .collect();
    let best = corr[lo..=hi].iter().copied().fold(f64::MIN, f64::max);
    let mut l = (lo..=hi).find(|&l| corr[l] >= 0.9 * best).unwrap();
    while l < hi && corr[l + 1] > corr[l] {
        l += 1;
    }
    let (y0, y1, y2) = (corr[l - 1], corr[l], corr[l + 1]);
    let den = y0 - 2.0 * y1 + y2;
    let shift = if den.abs() > 1e-12 {
        0.5 * (y0 - y2) / den
    } else {
        0.0
    };
    f64::from(RATE) / (l as f64 + shift)
}

/// Best normalized autocorrelation in the pitch range (harmonicity).
fn harmonicity(y: &[f64], at: f64, win: f64) -> f64 {
    let a = idx(at);
    let n = idx(win);
    let x = &y[a..a + n];
    let lo = (f64::from(RATE) / 1000.0) as usize;
    let hi = (f64::from(RATE) / 70.0) as usize;
    let m = n - hi - 1;
    (lo..=hi)
        .map(|l| {
            let (mut xy, mut xx, mut yy) = (0.0, 0.0, 0.0);
            for i in 0..m {
                xy += x[i] * x[i + l];
                xx += x[i] * x[i];
                yy += x[i + l] * x[i + l];
            }
            xy / (xx * yy).sqrt().max(1e-12)
        })
        .fold(f64::MIN, f64::max)
}

fn cents(a: f64, b: f64) -> f64 {
    1200.0 * (a / b).log2()
}

fn midi_hz(m: f64) -> f64 {
    440.0 * 2f64.powf((m - 69.0) / 12.0)
}

fn rms(y: &[f64]) -> f64 {
    (y.iter().map(|v| v * v).sum::<f64>() / y.len().max(1) as f64).sqrt()
}

/// 5 ms RMS frames.
fn env(y: &[f64]) -> Vec<f64> {
    y.chunks(idx(0.005)).map(rms).collect()
}

/// Active span (seconds) of `y` within [from, to): first and last 5 ms frame above -30 dB of
/// the loudest frame there.
fn active(y: &[f64], from: f64, to: f64) -> (f64, f64) {
    let e = env(&y[idx(from)..idx(to).min(y.len())]);
    let max = e.iter().copied().fold(0.0, f64::max);
    let thr = max * 10f64.powf(-30.0 / 20.0);
    let a = e.iter().position(|v| *v >= thr).unwrap();
    let b = e.iter().rposition(|v| *v >= thr).unwrap();
    (from + a as f64 * 0.005, from + (b + 1) as f64 * 0.005)
}

/// Spectral centroid of `y[at..at+win]` between 200 Hz and 5 kHz (Hann, direct DFT on a grid).
fn centroid(y: &[f64], at: f64, win: f64) -> f64 {
    let a = idx(at);
    let n = idx(win);
    let (mut num, mut den) = (0.0, 0.0);
    let mut f = 200.0;
    while f <= 5000.0 {
        let (mut re, mut im) = (0.0, 0.0);
        for i in 0..n {
            let w = 0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos();
            let ph = 2.0 * PI * f * i as f64 / f64::from(RATE);
            re += y[a + i] * w * ph.cos();
            im += y[a + i] * w * ph.sin();
        }
        let p = re * re + im * im;
        num += f * p;
        den += p;
        f += 20.0;
    }
    num / den
}

/// Frequency of the strongest spectral peak of `y[at..at+win]` between `lo` and `hi` Hz.
fn strongest(y: &[f64], at: f64, win: f64, lo: f64, hi: f64) -> f64 {
    let a = idx(at);
    let n = idx(win);
    let mut best = (0.0, lo);
    let mut f = lo;
    while f <= hi {
        let (mut re, mut im) = (0.0, 0.0);
        for i in 0..n {
            let w = 0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos();
            let ph = 2.0 * PI * f * i as f64 / f64::from(RATE);
            re += y[a + i] * w * ph.cos();
            im += y[a + i] * w * ph.sin();
        }
        let p = re * re + im * im;
        if p > best.0 {
            best = (p, f);
        }
        f += 5.0;
    }
    best.1
}

fn read_mono(p: &Path) -> Vec<f64> {
    let mut r = hound::WavReader::open(p).unwrap();
    r.samples::<i16>()
        .map(|v| f64::from(v.unwrap()) / 32768.0)
        .collect()
}

#[test]
fn contract_format_and_pitch() {
    let w = syllable("v-a.wav", 140.0, 120.0, 0.3);
    let out = vox(&spec(1.0, vec![syl(&w, 60.0, 0.2, 0.6)]));
    assert_keys_in_order(
        &out.line,
        &out.v,
        &[
            "type",
            "success",
            "output",
            "sample_rate",
            "duration_seconds",
            "syllables",
            "unvoiced_indices",
        ],
    );
    assert_eq!(out.v["type"], "vox");
    assert_eq!(out.v["success"], true);
    assert_eq!(out.v["sample_rate"], RATE);
    assert_eq!(out.v["duration_seconds"], 1.0);
    assert_eq!(out.v["syllables"], 1);
    assert_eq!(out.v["unvoiced_indices"], json!([]));
    assert_eq!(out.spec.channels, 1);
    assert_eq!(out.spec.sample_rate, RATE);
    assert_eq!(out.spec.bits_per_sample, 32);
    assert_eq!(out.spec.sample_format, hound::SampleFormat::Float);
    assert_eq!(out.y.len(), RATE as usize);
    let peak = out.y.iter().fold(0.0f64, |m, v| m.max(v.abs()));
    assert!((peak - 0.891_25).abs() < 1e-3, "{peak}");
    let f = pitch(&out.y, 0.45, 0.06);
    assert!(cents(f, midi_hz(60.0)).abs() < 25.0, "{f} Hz");
}

#[test]
fn every_note_lands_on_its_pitch() {
    let w = syllable("v-b.wav", 140.0, 120.0, 0.3);
    let notes = [45.0, 52.0, 60.0, 67.0, 74.0];
    let syls = notes
        .iter()
        .enumerate()
        .map(|(i, m)| syl(&w, *m, i as f64 * 0.6, 0.5))
        .collect();
    let out = vox(&spec(3.0, syls));
    for (i, m) in notes.iter().enumerate() {
        let f = pitch(&out.y, i as f64 * 0.6 + 0.2, 0.06);
        let c = cents(f, midi_hz(*m));
        eprintln!("midi {m}: {f:.2} Hz, {c:.1} cents");
        assert!(c.abs() < 25.0, "midi {m}: {f} Hz ({c} cents)");
    }
}

#[test]
fn placement_and_fill_duration() {
    let w = syllable("v-c.wav", 140.0, 120.0, 0.3);
    let out = vox(&spec(
        2.0,
        vec![syl(&w, 57.0, 0.5, 0.4), syl(&w, 62.0, 1.5, 0.25)],
    ));
    let (a0, a1) = active(&out.y, 0.3, 1.2);
    let (b0, b1) = active(&out.y, 1.2, 2.0);
    eprintln!("syllable 0 {a0:.3}-{a1:.3}, syllable 1 {b0:.3}-{b1:.3}");
    assert!((a0 - 0.5).abs() <= 0.015, "{a0}");
    assert!((a1 - 0.9).abs() <= 0.02, "{a1}");
    assert!((b0 - 1.5).abs() <= 0.015, "{b0}");
    assert!((b1 - 1.75).abs() <= 0.02, "{b1}");
    assert!(rms(&out.y[idx(0.95)..idx(1.45)]) < 1e-6);
    assert!(rms(&out.y[..idx(0.49)]) < 1e-6);
}

#[test]
fn natural_time_keeps_the_spoken_length_and_nucleus_alignment_leans_in() {
    let w = syllable("v-d.wav", 140.0, 120.0, 0.3);
    let src = read_mono(&w);
    let (s0, s1) = active(&src, 0.0, src.len() as f64 / f64::from(RATE));
    let mut nat = syl(&w, 55.0, 0.2, 1.2);
    nat["timeMode"] = json!("natural");
    let out = vox(&spec(1.6, vec![nat]));
    let (a0, a1) = active(&out.y, 0.0, 1.6);
    eprintln!("source active {:.3}, output active {:.3}", s1 - s0, a1 - a0);
    assert!(((a1 - a0) - (s1 - s0)).abs() <= 0.02);
    assert!((a0 - 0.2).abs() <= 0.015);
    // align: nucleus puts the vowel on the beat; the 30 ms burst leans in before it.
    let mut al = syl(&w, 55.0, 0.5, 0.4);
    al["align"] = json!("nucleus");
    let out = vox(&spec(1.2, vec![al]));
    let (b0, b1) = active(&out.y, 0.0, 1.2);
    eprintln!("nucleus-aligned active {b0:.3}-{b1:.3}");
    assert!((b0 - 0.47).abs() <= 0.015, "{b0}");
    assert!((b1 - 0.9).abs() <= 0.02, "{b1}");
}

#[test]
fn formants_stay_and_formant_warp_moves_them() {
    let w = syllable("v-e.wav", 130.0, 130.0, 0.5);
    let src = read_mono(&w);
    let c_src = centroid(&src, 0.25, 0.1);
    let up = vox(&spec(1.0, vec![syl(&w, 60.0, 0.0, 0.8)]));
    let c_up = centroid(&up.y, 0.3, 0.1);
    let mut warped = syl(&w, 60.0, 0.0, 0.8);
    warped["formantWarp"] = json!(1.5);
    let wp = vox(&spec(1.0, vec![warped]));
    let c_w = centroid(&wp.y, 0.3, 0.1);
    eprintln!("centroid source {c_src:.0} Hz, octave up {c_up:.0}, warp 1.5 {c_w:.0}");
    assert!((c_up / c_src - 1.0).abs() < 0.2, "{c_up} vs {c_src}");
    // The first formant (700 Hz in the source) under the new harmonics, then warped by 1.5.
    let (f_src, f_up, f_w) = (
        strongest(&src, 0.25, 0.1, 400.0, 2000.0),
        strongest(&up.y, 0.3, 0.1, 400.0, 2000.0),
        strongest(&wp.y, 0.3, 0.1, 400.0, 2000.0),
    );
    eprintln!("strongest peak source {f_src} Hz, octave up {f_up}, warp 1.5 {f_w}");
    assert!((f_up - 700.0).abs() < 150.0, "{f_up}");
    assert!(f_w > 950.0 && c_w > c_up, "{f_w} {c_w}");
    // Pitch still on the note under warp.
    assert!(cents(pitch(&wp.y, 0.3, 0.06), midi_hz(60.0)).abs() < 25.0);
}

fn pitch_track(y: &[f64], from: f64, to: f64) -> Vec<f64> {
    let mut t = from;
    let mut v = Vec::new();
    while t + 0.03 < to {
        v.push(cents(pitch(y, t, 0.03), midi_hz(57.0)));
        t += 0.01;
    }
    v
}

#[test]
fn vibrato_depth_and_retune_free_lock() {
    let w = syllable("v-f.wav", 140.0, 120.0, 0.3);
    let plain = vox(&spec(1.8, vec![syl(&w, 57.0, 0.1, 1.6)]));
    let tr = pitch_track(&plain.y, 0.4, 1.4);
    let span =
        tr.iter().copied().fold(f64::MIN, f64::max) - tr.iter().copied().fold(f64::MAX, f64::min);
    eprintln!("locked span {span:.1} cents");
    assert!(span < 30.0, "{span}");
    let mut v = syl(&w, 57.0, 0.1, 1.6);
    v["vibrato"] = json!({"rateHz": 5.0, "depthCents": 100, "onsetMs": 0, "riseMs": 0,
                          "ampDepth": 0, "phaseDeg": 0});
    let vib = vox(&spec(1.8, vec![v]));
    let tr = pitch_track(&vib.y, 0.4, 1.4);
    let (mx, mn) = (
        tr.iter().copied().fold(f64::MIN, f64::max),
        tr.iter().copied().fold(f64::MAX, f64::min),
    );
    eprintln!("vibrato {mn:.1}..{mx:.1} cents");
    assert!(
        (mx - 100.0).abs() < 35.0 && (mn + 100.0).abs() < 35.0,
        "{mn}..{mx}"
    );
}

#[test]
fn melisma_steps_through_its_pitches() {
    let w = syllable("v-g.wav", 140.0, 120.0, 0.3);
    let mut m = syl(&w, 60.0, 0.0, 1.0);
    m["pitches"] = json!([{"midi": 60, "durSec": 0.5}, {"midi": 64, "durSec": 0.5}]);
    let out = vox(&spec(1.2, vec![m]));
    let a = pitch(&out.y, 0.2, 0.06);
    let b = pitch(&out.y, 0.7, 0.06);
    assert!(cents(a, midi_hz(60.0)).abs() < 25.0, "{a}");
    assert!(cents(b, midi_hz(64.0)).abs() < 25.0, "{b}");
}

#[test]
fn unvoiced_syllables_are_reported_and_inhales_are_not() {
    let w = syllable("v-h.wav", 140.0, 120.0, 0.3);
    let mut x = zeros(0.02);
    x.extend(noise(0.3, 4));
    x.extend(zeros(0.02));
    let n = write_syllable("v-noise.wav", &x);
    let mut inhale = syl(&n, 60.0, 1.4, 0.3);
    inhale["kind"] = json!("inhale");
    let out = vox(&spec(
        2.0,
        vec![syl(&w, 60.0, 0.0, 0.4), syl(&n, 60.0, 0.6, 0.4), inhale],
    ));
    assert_eq!(out.v["unvoiced_indices"], json!([1]));
    // Both noise syllables are still there.
    assert!(rms(&out.y[idx(0.65)..idx(0.95)]) > 0.01);
    let (i0, i1) = active(&out.y, 1.3, 2.0);
    assert!(
        (i0 - 1.4).abs() <= 0.015 && (i1 - 1.7).abs() <= 0.02,
        "{i0}-{i1}"
    );
}

#[test]
fn reverse_plays_the_fragment_backwards() {
    let w = syllable("v-i.wav", 140.0, 120.0, 0.3);
    let mut fwd = syl(&w, 55.0, 0.1, 0.6);
    fwd["timeMode"] = json!("natural");
    let mut rev = fwd.clone();
    rev["reverse"] = json!(true);
    let f = vox(&spec(0.8, vec![fwd]));
    let r = vox(&spec(0.8, vec![rev]));
    let (a0, a1) = active(&f.y, 0.0, 0.8);
    let q = (a1 - a0) / 6.0;
    let early = |y: &[f64]| rms(&y[idx(a0)..idx(a0 + q)]);
    let late = |y: &[f64]| rms(&y[idx(a1 - q)..idx(a1)]);
    eprintln!(
        "forward early/late {:.3}/{:.3}, reversed {:.3}/{:.3}",
        early(&f.y),
        late(&f.y),
        early(&r.y),
        late(&r.y)
    );
    assert!(early(&f.y) > late(&f.y));
    assert!(early(&r.y) < late(&r.y));
}

#[test]
fn word_segments_slice_at_the_unvoiced_gap() {
    let mut x = zeros(0.03);
    x.extend(formants(&buzz(120.0, 120.0, 0.2)));
    x.extend(noise(0.06, 2).iter().map(|v| v * 0.02));
    x.extend(formants(&buzz(200.0, 200.0, 0.2)));
    x.extend(zeros(0.03));
    let w = write_syllable("v-word.wav", &x);
    let part = |index: usize, start: f64| {
        let mut v = syl(&w, 60.0, start, 0.3);
        v["pitchMode"] = json!("natural");
        v["wavSegment"] = json!({"count": 2, "index": index});
        v
    };
    let out = vox(&spec(1.0, vec![part(0, 0.0), part(1, 0.5)]));
    let a = pitch(&out.y, 0.12, 0.06);
    let b = pitch(&out.y, 0.62, 0.06);
    eprintln!("segment pitches {a:.1} / {b:.1}");
    assert!(cents(a, 120.0).abs() < 40.0, "{a}");
    assert!(cents(b, 200.0).abs() < 40.0, "{b}");
}

#[test]
fn humanize_is_seeded() {
    let w = syllable("v-j.wav", 140.0, 120.0, 0.3);
    let make = |seed: u64| {
        let mut sp = spec(1.5, vec![syl(&w, 60.0, 0.1, 0.5), syl(&w, 64.0, 0.8, 0.5)]);
        sp["humanize"] =
            json!({"seed": seed, "pitchCents": 30, "timingMs": 20, "vibratoJitter": 0.5});
        sp["syllables"][0]["jitter"] = json!(0.5);
        sp["syllables"][1]["driftCents"] = json!(20);
        sp
    };
    let a = vox(&make(7));
    let b = vox(&make(7));
    let c = vox(&make(8));
    assert_eq!(a.bytes, b.bytes);
    assert_ne!(a.bytes, c.bytes);
}

#[test]
fn colour_knobs_shape_the_spectrum() {
    let w = syllable("v-k.wav", 130.0, 130.0, 0.5);
    let with = |k: &str, v: Value| {
        let mut x = syl(&w, 55.0, 0.0, 0.8);
        x[k] = v;
        vox(&spec(1.0, vec![x]))
    };
    let dull = with("tilt", json!(-1));
    let bright = with("tilt", json!(1));
    let (cd, cb) = (centroid(&dull.y, 0.3, 0.1), centroid(&bright.y, 0.3, 0.1));
    eprintln!("tilt -1 centroid {cd:.0}, +1 {cb:.0}");
    assert!(cb > cd * 1.3);
    let plain = with("breath", json!(0));
    let breathy = with("breath", json!(1));
    let (hp, hb) = (
        harmonicity(&plain.y, 0.3, 0.06),
        harmonicity(&breathy.y, 0.3, 0.06),
    );
    eprintln!("harmonicity plain {hp:.3}, breath 1 {hb:.3}");
    assert!(hp > 0.9 && hb < hp - 0.2, "{hp} {hb}");
    let sf = with("singersFormant", json!(1));
    assert!(centroid(&sf.y, 0.3, 0.1) > centroid(&plain.y, 0.3, 0.1));
    for o in [&dull, &bright, &breathy, &sf] {
        assert!(o.y.iter().all(|v| v.is_finite()));
    }
}

#[test]
fn envelope_and_gain_shape_loudness() {
    let w = syllable("v-l.wav", 130.0, 130.0, 0.5);
    let shaped = |e: &str| {
        let mut x = syl(&w, 55.0, 0.0, 1.0);
        x["envelope"] = json!(e);
        vox(&spec(1.0, vec![x]))
    };
    let swell = shaped("swell");
    let fall = shaped("fall");
    let early = |y: &[f64]| rms(&y[idx(0.1)..idx(0.3)]);
    let late = |y: &[f64]| rms(&y[idx(0.6)..idx(0.8)]);
    assert!(early(&swell.y) < 0.7 * late(&swell.y));
    assert!(early(&fall.y) > 1.4 * late(&fall.y));
    let mut a = syl(&w, 55.0, 0.0, 0.6);
    let mut b = syl(&w, 55.0, 1.0, 0.6);
    a["gain"] = json!(1.0);
    b["gain"] = json!(0.5);
    let out = vox(&spec(1.8, vec![a, b]));
    let ratio = rms(&out.y[idx(1.2)..idx(1.4)]) / rms(&out.y[idx(0.2)..idx(0.4)]);
    assert!((ratio - 0.5).abs() < 0.05, "{ratio}");
}

/// Run vox expecting a refusal: exit 1, the envelope on STDOUT, stderr empty, no output file.
fn refused(spec_text: &str, code: &str) -> Value {
    let sp = scratch("bad-spec.json");
    std::fs::write(&sp, spec_text).unwrap();
    let o = scratch("bad-vox.wav");
    let r = run(&["vox", "--spec", s(&sp), "--output", s(&o)]);
    assert_eq!(r.code, 1, "expected failure for {spec_text}: {}", r.stdout);
    assert!(r.stderr.is_empty(), "stderr: {}", r.stderr);
    let v: Value = serde_json::from_str(r.stdout.trim()).unwrap();
    assert_eq!(v["type"], "error");
    assert_eq!(v["code"], code, "{spec_text}: {v}");
    assert!(!v["message"].as_str().unwrap().is_empty());
    assert!(!o.exists());
    v
}

#[test]
fn refusals_report_on_stdout() {
    let w = syllable("v-r.wav", 140.0, 120.0, 0.3);
    let good = spec(1.0, vec![syl(&w, 60.0, 0.0, 0.5)]);
    let with = |f: &dyn Fn(&mut Value)| {
        let mut v = good.clone();
        f(&mut v);
        serde_json::to_string(&v).unwrap()
    };
    refused("not json", "INVALID_SPEC");
    refused("{}", "INVALID_SPEC");
    refused(&with(&|v| v["specVersion"] = json!(2)), "INVALID_SPEC");
    refused(&with(&|v| v["sampleRate"] = json!(1000)), "INVALID_SPEC");
    refused(&with(&|v| v["durationSec"] = json!(0)), "INVALID_SPEC");
    refused(&with(&|v| v["durationSec"] = json!(5000)), "INVALID_SPEC");
    refused(&with(&|v| v["syllables"] = json!([])), "INVALID_SPEC");
    refused(
        &with(&|v| v["syllables"][0]["midi"] = json!(128)),
        "INVALID_SPEC",
    );
    refused(
        &with(&|v| v["syllables"][0]["startSec"] = json!(-1)),
        "INVALID_SPEC",
    );
    refused(
        &with(&|v| v["syllables"][0]["durSec"] = json!(0)),
        "INVALID_SPEC",
    );
    refused(
        &with(&|v| v["syllables"][0]["pitchMode"] = json!("sing")),
        "INVALID_SPEC",
    );
    refused(
        &with(&|v| v["syllables"][0]["timeMode"] = json!("x")),
        "INVALID_SPEC",
    );
    refused(
        &with(&|v| v["syllables"][0]["kind"] = json!("x")),
        "INVALID_SPEC",
    );
    refused(
        &with(&|v| v["syllables"][0]["envelope"] = json!("x")),
        "INVALID_SPEC",
    );
    refused(
        &with(&|v| v["syllables"][0]["align"] = json!("x")),
        "INVALID_SPEC",
    );
    refused(
        &with(&|v| v["syllables"][0]["wavSegment"] = json!({"count": 2, "index": 2})),
        "INVALID_SPEC",
    );
    refused(
        &with(&|v| v["syllables"][0]["pitches"] = json!([{"midi": 60, "durSec": 0}])),
        "INVALID_SPEC",
    );
    let missing = scratch("v-missing.wav");
    refused(
        &with(&|v| v["syllables"][0]["wav"] = json!(s(&missing))),
        "AUDIO_FILE_ERROR",
    );
    // Argument errors are on stdout too.
    let r = run(&["vox", "--spec"]);
    assert_eq!(r.code, 1);
    assert!(r.stderr.is_empty());
    let v: Value = serde_json::from_str(r.stdout.trim()).unwrap();
    assert_eq!(v["code"], "MISSING_ARGUMENT");
    let r = run(&["vox", "--spec", "x.json", "--output", "o.wav", "--json"]);
    let v: Value = serde_json::from_str(r.stdout.trim()).unwrap();
    assert_eq!(v["code"], "UNKNOWN_FLAG");
    let r = run(&[
        "vox",
        "--spec",
        s(&scratch("nope.json")),
        "--output",
        "o.wav",
    ]);
    let v: Value = serde_json::from_str(r.stdout.trim()).unwrap();
    assert_eq!(v["code"], "INVALID_SPEC");
    // An output folder that does not exist.
    let sp = scratch("ok-spec.json");
    std::fs::write(&sp, serde_json::to_string(&good).unwrap()).unwrap();
    let bad_out = scratch("no-such-dir").join("o.wav");
    let r = run(&["vox", "--spec", s(&sp), "--output", s(&bad_out)]);
    assert_eq!(r.code, 1);
    let v: Value = serde_json::from_str(r.stdout.trim()).unwrap();
    assert_eq!(v["code"], "OUTPUT_WRITE_ERROR");
    assert!(!bad_out.exists());
}
