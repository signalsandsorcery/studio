//! The chop family (`trim`, `trim-range`, `filter-sweep`, `tape-stop`, `echo`): output lengths,
//! measured DSP behaviour, and the JSON contract the app reads (census §3.6-3.11).

mod common;
use common::*;

use std::path::{Path, PathBuf};

fn read_wav(p: &Path) -> (hound::WavSpec, Vec<f32>) {
    let mut r = hound::WavReader::open(p).unwrap();
    let spec = r.spec();
    let d = r.samples::<f32>().map(Result::unwrap).collect();
    (spec, d)
}

fn out_path(name: &str) -> PathBuf {
    scratch(name)
}

/// Run a command expected to succeed; the single stdout line and its JSON.
fn ok(args: &[&str]) -> (String, serde_json::Value) {
    let r = run(args);
    assert_eq!(r.code, 0, "{args:?} failed: {}", r.stderr);
    assert!(r.stderr.is_empty(), "stderr: {}", r.stderr);
    let line = r.stdout.trim().lines().next().unwrap().to_string();
    assert_eq!(r.stdout.trim().lines().count(), 1);
    let v = serde_json::from_str(&line).unwrap();
    (line, v)
}

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

/// A ramp so every frame is distinct: frame i holds (i+1) / n (and its negative on the right).
fn ramp_stereo(n: usize) -> Vec<Vec<f32>> {
    let l: Vec<f32> = (0..n).map(|i| (i + 1) as f32 / n as f32).collect();
    let r = l.iter().map(|v| -v).collect();
    vec![l, r]
}

// ---------------------------------------------------------------- trim

#[test]
fn trim_cuts_exact_bars_from_the_downbeat() {
    let rate = 44_100;
    let bpm = 120.0;
    // Silence, then a click every beat starting at 0.7 s (the known downbeat).
    let times: Vec<f64> = (0..24).map(|k| 0.7 + 0.5 * f64::from(k)).collect();
    let p = write_f32("trim-in.wav", rate, &[clicks_at(rate, &times, 13.0)]);
    let o = out_path("trim-out.wav");
    let (line, v) = ok(&[
        "trim",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--bpm",
        "120",
        "--bars",
        "2",
        "--meter",
        "4",
    ]);
    assert_keys_in_order(
        &line,
        &v,
        &[
            "type",
            "success",
            "sample_rate",
            "output_beats",
            "downbeat_sample",
            "detected_bpm",
            "input_beats",
            "input_start_sample",
        ],
    );
    assert_eq!(v["type"], "trim");
    assert_eq!(v["success"], true);
    assert_eq!(v["sample_rate"], rate);
    let start = v["input_start_sample"].as_u64().unwrap() as i64;
    let want = (0.7 * f64::from(rate)) as i64;
    // Within 2 ms of the true attack.
    assert!((start - want).abs() <= 88, "downbeat {start} vs {want}");
    assert_eq!(v["downbeat_sample"], 0);
    let ob: Vec<u64> = v["output_beats"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_u64().unwrap())
        .collect();
    assert_eq!(ob, (0..8).map(|k| k * 22_050).collect::<Vec<u64>>());
    let ib: Vec<u64> = v["input_beats"]
        .as_array()
        .unwrap()
        .iter()
        .map(|x| x.as_u64().unwrap())
        .collect();
    assert_eq!(ib, ob.iter().map(|b| b + start as u64).collect::<Vec<_>>());
    let bpm_seen = v["detected_bpm"].as_f64().unwrap();
    assert!((bpm_seen - bpm).abs() < 2.0, "detected {bpm_seen}");
    let (spec, d) = read_wav(&o);
    assert_eq!(spec.sample_format, hound::SampleFormat::Float);
    assert_eq!(spec.bits_per_sample, 32);
    assert_eq!(spec.channels, 1);
    // bars * meter * 60 / bpm * rate
    assert_eq!(d.len(), 2 * 4 * 22_050);
    // The cut begins on the click: the first 2 ms hold the burst's energy.
    let head: f32 = d[..200].iter().map(|x| x.abs()).sum();
    assert!(head > 1.0, "no click at the cut start");
}

#[test]
fn trim_pads_to_exact_length_when_input_is_short() {
    let rate = 48_000;
    let p = write_f32("trim-short.wav", rate, &[clicks_at(rate, &[0.1, 0.6], 1.0)]);
    let o = out_path("trim-short-out.wav");
    ok(&[
        "trim",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--bpm",
        "90",
        "--bars",
        "4",
        "--meter",
        "4",
    ]);
    let (_, d) = read_wav(&o);
    assert_eq!(
        d.len(),
        (16.0 * 60.0 / 90.0 * 48_000.0_f64).round() as usize
    );
}

/// A short input: the output keeps every beat of the padded cut, but the raw-domain beats (the
/// app's snap targets over the un-trimmed waveform) stop at the input's last frame.
#[test]
fn trim_raw_beats_stay_inside_a_short_input() {
    let rate = 44_100;
    let times: Vec<f64> = (0..5).map(|k| 0.3 + 0.5 * f64::from(k)).collect();
    let n = (2.5 * f64::from(rate)) as u64;
    let p = write_f32("trim-short-raw.wav", rate, &[clicks_at(rate, &times, 2.5)]);
    let o = out_path("trim-short-raw-out.wav");
    let (_, v) = ok(&[
        "trim",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--bpm",
        "120",
        "--bars",
        "2",
        "--meter",
        "4",
    ]);
    let nums = |k: &str| -> Vec<u64> {
        v[k].as_array()
            .unwrap()
            .iter()
            .map(|x| x.as_u64().unwrap())
            .collect()
    };
    let (ob, ib) = (nums("output_beats"), nums("input_beats"));
    let start = v["input_start_sample"].as_u64().unwrap();
    assert_eq!(ob.len(), 8, "the padded cut keeps all 8 beats");
    assert!(!ib.is_empty() && ib.len() < ob.len(), "{ib:?}");
    assert!(
        ib.iter().all(|b| *b < n),
        "raw beat past the input end: {ib:?}"
    );
    assert_eq!(
        ib,
        ob[..ib.len()].iter().map(|b| b + start).collect::<Vec<_>>()
    );
}

// ---------------------------------------------------------------- trim-range

#[test]
fn trim_range_sample_form_is_exact() {
    let p = write_f32("tr-s.wav", 44_100, &ramp_stereo(10_000));
    let o = out_path("tr-s-out.wav");
    let r = run(&[
        "trim-range",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--bpm",
        "120",
        "--meter",
        "4",
        "--start-sample",
        "1234",
        "--duration-samples",
        "4321",
    ]);
    assert_eq!(r.code, 0, "{}", r.stderr);
    let (spec, d) = read_wav(&o);
    assert_eq!(spec.channels, 2);
    assert_eq!(spec.sample_rate, 44_100);
    assert_eq!(d.len(), 4321 * 2);
    let (_, src) = read_wav(&p);
    assert_eq!(&d[..], &src[1234 * 2..(1234 + 4321) * 2]);
}

fn beat_form(name: &str, extra: &[&str]) -> (serde_json::Value, Vec<f32>, Vec<f32>) {
    // 2 s at 120 bpm, 44.1 kHz: 4 beats of 22050 frames.
    let p = write_f32(&format!("{name}.wav"), 44_100, &ramp_stereo(88_200 + 500));
    let o = out_path(&format!("{name}-out.wav"));
    let mut args = vec![
        "trim-range",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--bpm",
        "120",
        "--meter",
        "4",
        "--start-beat",
        "0",
        "--duration-beats",
        "4",
    ];
    args.extend_from_slice(extra);
    let (line, v) = ok(&args);
    assert_keys_in_order(
        &line,
        &v,
        &[
            "type",
            "success",
            "output",
            "samples",
            "duration_s",
            "sample_rate",
            "channels",
        ],
    );
    let (_, src) = read_wav(&p);
    let (_, d) = read_wav(&o);
    (v, src, d)
}

#[test]
fn trim_range_beat_form_contract_and_length() {
    let (v, src, d) = beat_form("tr-b", &[]);
    assert_eq!(v["type"], "trim-range");
    assert_eq!(v["success"], true);
    assert!(v["output"].as_str().unwrap().ends_with("tr-b-out.wav"));
    assert_eq!(v["samples"], 88_200);
    assert_eq!(v["duration_s"], 2.0);
    assert_eq!(v["sample_rate"], 44_100);
    assert_eq!(v["channels"], 2);
    assert_eq!(&d[..], &src[..88_200 * 2]);
}

#[test]
fn reverse_is_an_exact_mirror() {
    let (_, src, d) = beat_form("tr-rev", &["--reverse"]);
    let n = 88_200;
    for i in 0..n {
        assert_eq!(d[i * 2], src[(n - 1 - i) * 2]);
        assert_eq!(d[i * 2 + 1], src[(n - 1 - i) * 2 + 1]);
    }
}

#[test]
fn stutter_repeats_are_exact_copies() {
    let (v, src, d) = beat_form("tr-stu", &["--stutter-repeats", "8"]);
    assert_eq!(v["samples"], 88_200);
    let piece = 88_200 / 8 * 2;
    for k in 0..8 {
        assert_eq!(&d[k * piece..(k + 1) * piece], &src[..piece], "repeat {k}");
    }
}

#[test]
fn chopped_reverses_then_stutters() {
    let (_, src, d) = beat_form("tr-chop", &["--reverse", "--stutter-repeats", "4"]);
    let n = 88_200;
    let piece = n / 4;
    for k in 0..4 {
        for i in 0..piece {
            assert_eq!(d[(k * piece + i) * 2], src[(n - 1 - i) * 2]);
        }
    }
}

// ---------------------------------------------------------------- filter-sweep

/// Energy of `x` (one window, Hann) in [lo, hi) Hz, by FFT.
fn band_energy(x: &[f32], rate: u32, lo: f64, hi: f64) -> f64 {
    use rustfft::{num_complex::Complex, FftPlanner};
    let n = x.len();
    let mut buf: Vec<Complex<f64>> = x
        .iter()
        .enumerate()
        .map(|(i, v)| {
            let w = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n as f64).cos();
            Complex::new(f64::from(*v) * w, 0.0)
        })
        .collect();
    FftPlanner::new().plan_fft_forward(n).process(&mut buf);
    let bin = f64::from(rate) / n as f64;
    buf[..n / 2]
        .iter()
        .enumerate()
        .filter(|(k, _)| {
            let f = *k as f64 * bin;
            f >= lo && f < hi
        })
        .map(|(_, c)| c.norm_sqr())
        .sum()
}

fn sweep(name: &str, start: &str, end: &str) -> (Vec<f32>, Vec<f32>) {
    let rate = 44_100;
    // Two tones: 100 Hz (below 2400) and 8 kHz (above), 4 s.
    let a = sine(rate, 100.0, -12.0, 4.0, 0.0);
    let b = sine(rate, 8000.0, -12.0, 4.0, 0.0);
    let x: Vec<f32> = a.iter().zip(&b).map(|(p, q)| p + q).collect();
    let p = write_f32(&format!("{name}.wav"), rate, &[x]);
    let o = out_path(&format!("{name}-out.wav"));
    let (line, v) = ok(&[
        "filter-sweep",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--type",
        "highpass",
        "--start-hz",
        start,
        "--end-hz",
        end,
        "--curve",
        "exp",
    ]);
    assert_keys_in_order(&line, &v, &["type", "success", "output"]);
    assert_eq!(v["type"], "filter-sweep");
    let (spec, d) = read_wav(&o);
    assert_eq!(spec.sample_format, hound::SampleFormat::Float);
    assert_eq!(d.len(), 4 * 44_100);
    let w = 8192;
    (d[2048..2048 + w].to_vec(), d[d.len() - w..].to_vec())
}

#[test]
fn filter_sweep_up_removes_lows_at_the_end_only() {
    let (head, tail) = sweep("fs-up", "20", "2400");
    let low_head = band_energy(&head, 44_100, 50.0, 200.0);
    let low_tail = band_energy(&tail, 44_100, 50.0, 200.0);
    let hi_head = band_energy(&head, 44_100, 6000.0, 10_000.0);
    let hi_tail = band_energy(&tail, 44_100, 6000.0, 10_000.0);
    // Start (cutoff ~20 Hz): 100 Hz passes. End (2400 Hz): 100 Hz is ~ -56 dB (2nd order).
    assert!(low_tail < low_head * 1e-3, "low {low_head} -> {low_tail}");
    // 8 kHz passes throughout (within 1 dB).
    assert!(
        (hi_tail / hi_head - 1.0).abs() < 0.26,
        "hi {hi_head} -> {hi_tail}"
    );
    assert!(low_head > 0.5 * hi_head);
}

#[test]
fn filter_sweep_down_brings_lows_back() {
    let (head, tail) = sweep("fs-down", "2400", "20");
    let low_head = band_energy(&head, 44_100, 50.0, 200.0);
    let low_tail = band_energy(&tail, 44_100, 50.0, 200.0);
    assert!(low_head < low_tail * 1e-2, "low {low_head} -> {low_tail}");
}

// ---------------------------------------------------------------- tape-stop

/// Zero-crossing rate per window of `w` frames (a pitch proxy for a pure tone).
fn zcr(x: &[f32], w: usize) -> Vec<usize> {
    x.chunks_exact(w)
        .map(|c| {
            c.windows(2)
                .filter(|p| (p[0] >= 0.0) != (p[1] >= 0.0))
                .count()
        })
        .collect()
}

fn tape(name: &str, dir: &str) -> Vec<f32> {
    let rate = 44_100;
    let p = write_f32(
        &format!("{name}.wav"),
        rate,
        &[sine(rate, 1000.0, -6.0, 3.0, 0.0)],
    );
    let o = out_path(&format!("{name}-out.wav"));
    let (line, v) = ok(&[
        "tape-stop",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--direction",
        dir,
        "--span-seconds",
        "2",
        "--curve",
        "lin",
    ]);
    assert_keys_in_order(&line, &v, &["type", "success", "output"]);
    assert_eq!(v["type"], "tape-stop");
    let (_, d) = read_wav(&o);
    assert_eq!(d.len(), 3 * 44_100, "output keeps the input length");
    d
}

/// Stop collapses the FINAL span (the app's `sample-effect-render.ts` contract): full speed
/// and unchanged samples up to the span, then the pitch falls to a halt at the last frame.
#[test]
fn tape_stop_plays_then_falls_over_the_final_span() {
    let d = tape("ts-stop", "stop");
    // 3 s input, 2 s span: the first second is the input, untouched.
    let src = sine(44_100, 1000.0, -6.0, 3.0, 0.0);
    assert!(
        d[..44_100]
            .iter()
            .zip(&src[..44_100])
            .all(|(a, b)| (a - b).abs() < 1e-6),
        "the head before the span must be the input"
    );
    let z = zcr(&d[44_100..], 4410);
    assert!(z.windows(2).all(|p| p[1] <= p[0]), "not falling: {z:?}");
    assert!(z[0] >= 180 && *z.last().unwrap() <= 15, "{z:?}");
}

#[test]
fn tape_start_pitch_rises_monotonically() {
    let d = tape("ts-start", "start");
    let z = zcr(&d[..2 * 44_100], 4410);
    assert!(z.windows(2).all(|p| p[1] >= p[0]), "not rising: {z:?}");
    assert!(z[0] <= 15 && *z.last().unwrap() >= 180, "{z:?}");
    // Full speed after the span: 1 kHz = ~200 crossings per 0.1 s.
    let after = zcr(&d[2 * 44_100 + 100..], 4410);
    assert!(after.iter().all(|c| (198..=202).contains(c)), "{after:?}");
}

// ---------------------------------------------------------------- echo

fn echo_run(name: &str, x: Vec<f32>, args: &[&str]) -> (String, serde_json::Value, Vec<f32>) {
    let p = write_f32(&format!("{name}.wav"), 1000, &[x]);
    let o = out_path(&format!("{name}-out.wav"));
    let mut a = vec!["echo", "--input", s(&p), "--output", s(&o)];
    a.extend_from_slice(args);
    let (line, v) = ok(&a);
    let (_, d) = read_wav(&o);
    (line, v, d)
}

#[test]
fn echo_impulse_taps_at_delay_multiples() {
    let mut x = vec![0.0f32; 1000];
    x[0] = 1.0;
    let (line, v, d) = echo_run(
        "echo-imp",
        x,
        &[
            "--delay-seconds",
            "0.1",
            "--feedback",
            "0.45",
            "--mix",
            "0.5",
            "--tail-seconds",
            "0",
        ],
    );
    assert_keys_in_order(&line, &v, &["type", "success", "output"]);
    assert_eq!(v["type"], "echo");
    assert_eq!(d.len(), 1000, "tail 0 keeps the length");
    assert!(
        (d[0] - 1.0).abs() < 1e-6,
        "the dry signal stays at full level"
    );
    for k in 1..10usize {
        let want = 0.5 * 0.45f32.powi(k as i32 - 1);
        assert!((d[k * 100] - want).abs() < 1e-6, "tap {k}: {}", d[k * 100]);
    }
    let others: f32 = d
        .iter()
        .enumerate()
        .filter(|(i, _)| i % 100 != 0)
        .map(|(_, v)| v.abs())
        .sum();
    assert_eq!(others, 0.0);
}

#[test]
fn echo_mix_and_tail() {
    let mut x = vec![0.0f32; 500];
    x[0] = 1.0;
    let args = |mix: &'static str, tail: &'static str| {
        [
            "--delay-seconds",
            "0.1",
            "--feedback",
            "0.5",
            "--mix",
            mix,
            "--tail-seconds",
            tail,
        ]
    };
    let (_, _, dry) = echo_run("echo-dry", x.clone(), &args("0", "0"));
    assert_eq!(dry, x, "mix 0 is the dry input");
    let (_, _, wet) = echo_run("echo-wet", x.clone(), &args("1", "0.5"));
    assert_eq!(wet.len(), 1000, "tail adds 0.5 s");
    assert_eq!(wet[0], 1.0, "mix 1 keeps the dry signal at full level");
    assert_eq!(wet[100], 1.0, "mix 1: first echo at full level");
    // Echoes keep ringing in the tail.
    assert!((wet[900] - 0.5f32.powi(8)).abs() < 1e-7);
}

/// T4 parity (mac-a: users must not hear a change): the dry signal stays at unity at every mix
/// and `mix` scales only the echoes, the law measured on the previous tool (impulse 0.5 at
/// 44.1 kHz, delay 0.1 s: dry tap 1.0 x at mix 0, 0.25, 0.5, 0.75, 1; first echo = mix; with
/// feedback 0.45 the k-th echo = mix * 0.45^(k-1)). At the app's fixed `--mix 0.5` the dry level
/// is therefore 0 dB, not the -6 dB a wet/dry crossfade would give.
#[test]
fn echo_keeps_the_dry_signal_at_full_level_at_every_mix() {
    let mut x = vec![0.0f32; 1000];
    x[100] = 0.5;
    for mix in ["0", "0.25", "0.5", "0.75", "1"] {
        let m: f32 = mix.parse().unwrap();
        let (_, _, d) = echo_run(
            "echo-par",
            x.clone(),
            &[
                "--delay-seconds",
                "0.1",
                "--feedback",
                "0.45",
                "--mix",
                mix,
                "--tail-seconds",
                "0",
            ],
        );
        assert!((d[100] - 0.5).abs() < 1e-7, "mix {mix}: dry {}", d[100]);
        for k in 1..8usize {
            let want = 0.5 * m * 0.45f32.powi(k as i32 - 1);
            assert!(
                (d[100 + k * 100] - want).abs() < 1e-6,
                "mix {mix} tap {k}: {}",
                d[100 + k * 100]
            );
        }
    }
}

// ---------------------------------------------------------------- errors and dropped flags

fn some_wav() -> PathBuf {
    write_f32(
        "err-in.wav",
        44_100,
        &[sine(44_100, 440.0, -12.0, 0.5, 0.0)],
    )
}

#[test]
fn dropped_flags_are_unknown() {
    let p = some_wav();
    let o = out_path("err-out.wav");
    let (i, out) = (s(&p), s(&o));
    let cases: Vec<Vec<&str>> = vec![
        vec![
            "trim-range",
            "--input",
            i,
            "--output",
            out,
            "--bpm",
            "120",
            "--meter",
            "4",
            "--start-beat",
            "0",
            "--duration-beats",
            "1",
            "--fade-in-beats",
            "1",
        ],
        vec![
            "trim-range",
            "--input",
            i,
            "--output",
            out,
            "--bpm",
            "120",
            "--meter",
            "4",
            "--start-beat",
            "0",
            "--duration-beats",
            "1",
            "--fade-out-beats",
            "1",
        ],
        vec![
            "trim-range",
            "--input",
            i,
            "--output",
            out,
            "--bpm",
            "120",
            "--meter",
            "4",
            "--start-beat",
            "0",
            "--duration-beats",
            "1",
            "--volume",
            "0.5",
        ],
        vec![
            "trim",
            "--input",
            i,
            "--output",
            out,
            "--bpm",
            "120",
            "--bars",
            "1",
            "--meter",
            "4",
            "--threshold",
            "1",
        ],
        vec![
            "filter-sweep",
            "--input",
            i,
            "--output",
            out,
            "--type",
            "highpass",
            "--start-hz",
            "20",
            "--end-hz",
            "2400",
            "--curve",
            "exp",
            "--q",
            "2",
        ],
        vec![
            "tape-stop",
            "--input",
            i,
            "--output",
            out,
            "--direction",
            "stop",
            "--span-seconds",
            "1",
            "--curve",
            "lin",
            "--mix",
            "1",
        ],
    ];
    for c in cases {
        let e = err_json(&c);
        assert_eq!(e["type"], "error", "{c:?}");
        assert_eq!(e["code"], "UNKNOWN_FLAG", "{c:?}");
        assert_eq!(e["severity"], "error");
        assert!(e["message"]
            .as_str()
            .unwrap()
            .starts_with("Unknown flag: --"));
    }
}

#[test]
fn dropped_values_are_refused() {
    let p = some_wav();
    let o = out_path("err-out2.wav");
    let (i, out) = (s(&p), s(&o));
    for (t, c) in [("lowpass", "exp"), ("highpass", "linear")] {
        let e = err_json(&[
            "filter-sweep",
            "--input",
            i,
            "--output",
            out,
            "--type",
            t,
            "--start-hz",
            "20",
            "--end-hz",
            "2400",
            "--curve",
            c,
        ]);
        assert_eq!(e["code"], "INVALID_ARGUMENT", "{t} {c}");
    }
    let e = err_json(&[
        "tape-stop",
        "--input",
        i,
        "--output",
        out,
        "--direction",
        "stop",
        "--span-seconds",
        "1",
        "--curve",
        "exp",
    ]);
    assert_eq!(e["code"], "INVALID_ARGUMENT");
    assert!(!o.exists(), "no output written on a refusal");
}

#[test]
fn error_envelope_shape_for_the_flat_commands() {
    let o = out_path("err-out3.wav");
    let r = run(&[
        "trim",
        "--input",
        "/nonexistent/x.wav",
        "--output",
        s(&o),
        "--bpm",
        "120",
        "--bars",
        "1",
        "--meter",
        "4",
    ]);
    assert_eq!(r.code, 1);
    assert!(r.stdout.is_empty());
    let line = r.stderr.trim();
    assert_eq!(line.lines().count(), 1);
    let v: serde_json::Value = serde_json::from_str(line).unwrap();
    assert_keys_in_order(line, &v, &["type", "code", "message", "severity"]);
    assert_eq!(v["code"], "AUDIO_FILE_ERROR");
    for cmd in ["trim-range", "filter-sweep", "tape-stop"] {
        let e = err_json(&[cmd, "--bogus"]);
        assert_eq!(e["type"], "error", "{cmd}");
        assert_eq!(e["code"], "UNKNOWN_FLAG", "{cmd}");
    }
}

#[test]
fn echo_error_is_the_nested_shape_on_all_of_stderr() {
    let p = some_wav();
    let o = out_path("err-echo.wav");
    for (args, code) in [
        (vec!["echo", "--bogus", "1"], "UNKNOWN_FLAG"),
        (
            vec![
                "echo",
                "--input",
                "/nonexistent/x.wav",
                "--output",
                s(&o),
                "--delay-seconds",
                "0.1",
                "--feedback",
                "0.45",
                "--mix",
                "0.5",
                "--tail-seconds",
                "0",
            ],
            "AUDIO_FILE_ERROR",
        ),
        (
            vec![
                "echo",
                "--input",
                s(&p),
                "--output",
                s(&o),
                "--delay-seconds",
                "0.1",
                "--feedback",
                "1.5",
                "--mix",
                "0.5",
                "--tail-seconds",
                "0",
            ],
            "INVALID_ARGUMENT",
        ),
    ] {
        let r = run(&args);
        assert_eq!(r.code, 1);
        assert!(r.stdout.is_empty());
        // The app parses the WHOLE stderr as one object and reads error.message.
        let whole = r.stderr.trim();
        let v: serde_json::Value = serde_json::from_str(whole).unwrap();
        assert_keys_in_order(whole, &v, &["error"]);
        let inner = &v["error"];
        // Byte-for-byte the census shape: message only (the code stays off echo's wire).
        assert_eq!(inner.as_object().unwrap().len(), 1, "{args:?} ({code})");
        assert!(!inner["message"].as_str().unwrap().is_empty());
    }
}

#[test]
fn trim_range_needs_exactly_one_form() {
    let p = some_wav();
    let o = out_path("err-tr.wav");
    let (i, out) = (s(&p), s(&o));
    let both = err_json(&[
        "trim-range",
        "--input",
        i,
        "--output",
        out,
        "--bpm",
        "120",
        "--meter",
        "4",
        "--start-sample",
        "0",
        "--duration-samples",
        "10",
        "--start-beat",
        "0",
        "--duration-beats",
        "1",
    ]);
    assert_eq!(both["code"], "INVALID_ARGUMENT");
    let neither = err_json(&[
        "trim-range",
        "--input",
        i,
        "--output",
        out,
        "--bpm",
        "120",
        "--meter",
        "4",
    ]);
    assert_eq!(neither["code"], "INVALID_ARGUMENT");
    let past = err_json(&[
        "trim-range",
        "--input",
        i,
        "--output",
        out,
        "--bpm",
        "120",
        "--meter",
        "4",
        "--start-sample",
        "999999",
        "--duration-samples",
        "10",
    ]);
    assert_eq!(past["code"], "INVALID_ARGUMENT");
    assert!(!o.exists());
}

#[test]
fn trim_skips_a_faint_lead_in_before_the_downbeat() {
    let rate = 44_100;
    let times: Vec<f64> = (0..16).map(|k| 1.0 + 0.5 * f64::from(k)).collect();
    let mut x = clicks_at(rate, &times, 10.0);
    // A click at -30 dB relative, 0.4 s in: an onset, but not the downbeat.
    let faint = clicks_at(rate, &[0.4], 10.0);
    for (a, b) in x.iter_mut().zip(&faint) {
        *a += 0.03 * b;
    }
    let p = write_f32("trim-faint.wav", rate, &[x]);
    let o = out_path("trim-faint-out.wav");
    let (_, v) = ok(&[
        "trim",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--bpm",
        "120",
        "--bars",
        "1",
        "--meter",
        "4",
    ]);
    let start = v["input_start_sample"].as_i64().unwrap();
    assert!((start - 44_100).abs() <= 88, "downbeat {start}");
}

/// A hum has no attack, and where it stops dead the detector sees an onset. That end is not the
/// downbeat: the cut would be a loop of silence. Cut off by the file's end, or before it.
#[test]
fn trim_of_a_hum_is_the_hum_and_not_the_silence_after_it() {
    let rate = 48_000u32;
    let hum = |from: f64, to: f64| -> Vec<f32> {
        (0..30 * rate)
            .map(|i| f64::from(i) / f64::from(rate))
            .map(|t| {
                let on = t >= from && t < to;
                let x = 0.1 * (2.0 * std::f64::consts::PI * 480.0 * t).sin();
                if on {
                    x as f32
                } else {
                    0.0
                }
            })
            .collect()
    };
    for (name, from, to, want) in [
        ("whole", 0.0, 30.0, 0),
        ("stops-early", 0.0, 25.0, 0),
        ("starts-late", 2.0, 25.0, 96_000),
    ] {
        let p = write_f32(&format!("trim-hum-{name}.wav"), rate, &[hum(from, to)]);
        let o = out_path(&format!("trim-hum-{name}-out.wav"));
        let (_, v) = ok(&[
            "trim",
            "--input",
            s(&p),
            "--output",
            s(&o),
            "--bpm",
            "120",
            "--bars",
            "4",
            "--meter",
            "4",
        ]);
        let start = v["input_start_sample"].as_i64().unwrap();
        assert!((start - want).abs() <= 1024, "{name}: {start}");
        let (_, out) = read_wav(&o);
        let quiet = out
            .chunks(4800)
            .skip(1)
            .filter(|w| w.iter().all(|x| x.abs() < 0.05))
            .count();
        assert_eq!(quiet, 0, "{name}: tenths of a second without the hum");
    }
}

#[test]
fn trim_range_value_guards() {
    let p = some_wav();
    let o = out_path("err-guards.wav");
    let (i, out) = (s(&p), s(&o));
    let base = [
        "trim-range",
        "--input",
        i,
        "--output",
        out,
        "--bpm",
        "120",
        "--meter",
        "4",
    ];
    let cases: [&[&str]; 4] = [
        // The beat form's switches do not belong to the sample form.
        &[
            "--start-sample",
            "0",
            "--duration-samples",
            "10",
            "--reverse",
        ],
        &[
            "--start-sample",
            "0",
            "--duration-samples",
            "10",
            "--stutter-repeats",
            "2",
        ],
        // An empty range.
        &["--start-sample", "0", "--duration-samples", "0"],
        // More repeats than frames (2 frames, 4 repeats).
        &[
            "--start-beat",
            "0",
            "--duration-beats",
            "0.0001",
            "--stutter-repeats",
            "4",
        ],
    ];
    for c in cases {
        let mut a = base.to_vec();
        a.extend_from_slice(c);
        let e = err_json(&a);
        assert_eq!(e["code"], "INVALID_ARGUMENT", "{c:?}");
        if c[3] == "0" && c[1] == "0" {
            // The empty range is named as such, not reported as a start past the end.
            assert_eq!(e["message"], "The range is empty");
        }
    }
    let e = err_json(&[
        "trim", "--input", i, "--output", out, "--bpm", "0", "--bars", "1", "--meter", "4",
    ]);
    assert_eq!(e["code"], "INVALID_ARGUMENT");
    assert!(!o.exists());
}
