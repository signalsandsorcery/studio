//! The `process_audio` ops (census §3.16), measured independently of the DSP code: levels as
//! steady-state RMS ratios of sines, pitch from zero-crossing periods, decay from windowed energy.

mod common;
use common::*;

use std::path::{Path, PathBuf};

/// `(rate, channels, interleaved samples)` of a WAV the tool wrote (float32).
fn read(path: &Path) -> (u32, usize, Vec<f32>) {
    let mut r = hound::WavReader::open(path).unwrap();
    let s = r.spec();
    assert_eq!(s.sample_format, hound::SampleFormat::Float);
    assert_eq!(s.bits_per_sample, 32);
    let data = r.samples::<f32>().map(Result::unwrap).collect();
    (s.sample_rate, usize::from(s.channels), data)
}

fn channel(data: &[f32], ch: usize, c: usize) -> Vec<f32> {
    data.iter().skip(c).step_by(ch).copied().collect()
}

fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|v| f64::from(*v).powi(2)).sum::<f64>() / x.len() as f64).sqrt()
}

fn db(x: f64) -> f64 {
    20.0 * x.log10()
}

/// Run an op, require success and the `{"type","success","output"}` line; returns the output path.
fn op(cmd: &str, input: &Path, extra: &[&str]) -> PathBuf {
    let out = scratch(&format!("{cmd}-out.wav"));
    let mut args = vec![
        cmd,
        "--input",
        input.to_str().unwrap(),
        "--output",
        out.to_str().unwrap(),
    ];
    args.extend_from_slice(extra);
    let r = run(&args);
    assert_eq!(r.code, 0, "{args:?}: {}", r.stderr);
    assert!(r.stderr.is_empty());
    let line = r.stdout.trim();
    let v: serde_json::Value = serde_json::from_str(line).unwrap();
    assert_keys_in_order(line, &v, &["type", "success", "output"]);
    assert_eq!(v["type"], cmd);
    assert_eq!(v["success"], true);
    assert_eq!(v["output"], out.to_str().unwrap());
    out
}

/// Gain in dB of `cmd` on a 3 s mono sine at `hz` (48 kHz), from the RMS of the last 2 s.
fn sine_gain_db(cmd: &str, hz: f64, extra: &[&str]) -> f64 {
    let rate = 48_000;
    let x = sine(rate, hz, -20.0, 3.0, 0.0);
    let p = write_f32("sine.wav", rate, std::slice::from_ref(&x));
    let (_, _, y) = read(&op(cmd, &p, extra));
    assert_eq!(y.len(), x.len());
    let skip = rate as usize;
    db(rms(&y[skip..]) / rms(&x[skip..]))
}

#[test]
fn gain_is_exact_and_keeps_the_format() {
    let rate = 44_100;
    let l = sine(rate, 440.0, -12.0, 1.0, 0.0);
    let r = sine(rate, 660.0, -6.0, 1.0, 1.0);
    for p in [
        write_f32("g.wav", rate, &[l.clone(), r.clone()]),
        write_i16("g16.wav", rate, &[l.clone(), r.clone()]),
    ] {
        let mut src = hound::WavReader::open(&p).unwrap();
        let spec = src.spec();
        let x: Vec<f64> = if spec.sample_format == hound::SampleFormat::Float {
            src.samples::<f32>()
                .map(|s| f64::from(s.unwrap()))
                .collect()
        } else {
            src.samples::<i16>()
                .map(|s| f64::from(s.unwrap()) / 32768.0)
                .collect()
        };
        for gdb in ["6", "-9.5", "0"] {
            let (sr, ch, y) = read(&op("gain", &p, &["--db", gdb]));
            assert_eq!((sr, ch, y.len()), (rate, 2, x.len()));
            let want = 10f64.powf(gdb.parse::<f64>().unwrap() / 20.0);
            for (a, b) in x.iter().zip(&y) {
                assert!(
                    (f64::from(*b) - a * want).abs() <= 1e-6 * a.abs().max(1e-3),
                    "{a} * {want} != {b}"
                );
            }
        }
    }
}

#[test]
fn gain_does_not_clamp_overs() {
    let p = write_f32("g.wav", 48_000, &[sine(48_000, 100.0, -1.0, 0.5, 0.0)]);
    let (_, _, y) = read(&op("gain", &p, &["--db", "12"]));
    let peak = y.iter().fold(0f32, |m, v| m.max(v.abs()));
    assert!(peak > 3.0, "{peak}");
}

/// T4 parity (mac-a: users must not hear a change): `normalize` is loudness normalization to
/// -14 LUFS integrated, as the previous tool measured (`"mode":"lufs"`, every measurable input
/// landed on -14.0 LUFS). Expected values come from BS.1770: a stereo 997 Hz sine at -20 dBFS per
/// channel reads -20 LUFS (the K-weighting at 997 Hz cancels the -0.691 offset, and two equal
/// channels add +3.01 dB over the -3.01 dB of a sine's mean square), so normalize applies +6 dB;
/// it is checked here as a sample-exact gain, then re-measured with `loudness`.
#[test]
fn normalize_brings_integrated_loudness_to_minus_14_lufs() {
    let rate = 48_000;
    let l = sine(rate, 997.0, -20.0, 6.0, 0.0);
    let r = sine(rate, 997.0, -20.0, 6.0, 0.7);
    let p = write_f32("n.wav", rate, &[l.clone(), r.clone()]);
    let out = op("normalize", &p, &[]);
    let (_, ch, y) = read(&out);
    assert_eq!((ch, y.len()), (2, 2 * l.len()));
    let (_, m) = ok_json("loudness", &out);
    assert!((m["lufs"].as_f64().unwrap() - -14.0).abs() < 0.02, "{m}");
    // One gain for both channels, exactly +6 dB here (to the meter's tolerance).
    let g = rms(&channel(&y, 2, 0)) / rms(&l);
    assert!((db(g) - 6.0).abs() < 0.05, "gain {} dB", db(g));
    let bal_in = db(rms(&l) / rms(&r));
    let bal_out = db(rms(&channel(&y, 2, 0)) / rms(&channel(&y, 2, 1)));
    assert!((bal_in - bal_out).abs() < 1e-4);
}

/// T4 parity: the previous tool applied the loudness gain with no peak handling (measured: a
/// -27.75 LUFS click track came out at +12.18 dBFS from a float input). Here a high-crest input
/// (sparse 5 ms clicks at -1 dBFS peak, far quieter than -14 LUFS integrated) gets the full
/// gain: it lands on -14 LUFS and its peak goes well past 0 dBFS, kept, never clipped.
#[test]
fn normalize_keeps_overs_rather_than_limiting() {
    let rate = 48_000;
    let x = clicks(rate, 120.0, 6.0);
    let p = write_f32("crest.wav", rate, std::slice::from_ref(&x));
    let (_, before) = ok_json("loudness", &p);
    let out = op("normalize", &p, &[]);
    let (_, after) = ok_json("loudness", &out);
    assert!(
        (after["lufs"].as_f64().unwrap() - -14.0).abs() < 0.02,
        "{after}"
    );
    let (_, _, y) = read(&out);
    let peak = y.iter().fold(0f64, |m, v| m.max(f64::from(v.abs())));
    let want_gain = -14.0 - before["lufs"].as_f64().unwrap();
    assert!(want_gain > 6.0, "fixture must need a big gain: {want_gain}");
    let peak_in = x.iter().fold(0f64, |m, v| m.max(f64::from(v.abs())));
    assert!(
        (db(peak) - (db(peak_in) + want_gain)).abs() < 0.05,
        "peak {} dBFS",
        db(peak)
    );
    assert!(peak > 1.0, "overs are kept: {peak}");
}

/// An input with no gated loudness (under one 400 ms block) is copied unchanged, as the previous
/// tool did (`gain_db` 0 on a 200 ms tone).
#[test]
fn normalize_copies_an_unmeasurable_short_input() {
    let x = sine(48_000, 1000.0, -20.0, 0.2, 0.0);
    let p = write_f32("short.wav", 48_000, std::slice::from_ref(&x));
    let (_, _, y) = read(&op("normalize", &p, &[]));
    assert_eq!(y, x);
}

#[test]
fn normalize_copies_silence() {
    let p = write_f32("silent.wav", 48_000, &[vec![0.0; 4800], vec![0.0; 4800]]);
    let (_, ch, y) = read(&op("normalize", &p, &[]));
    assert_eq!((ch, y.len()), (2, 9600));
    assert!(y.iter().all(|v| *v == 0.0));
}

#[test]
fn eq_peaking_band_at_one_khz() {
    for g in [-12.0, -6.0, 6.0, 12.0] {
        let gs = format!("{g}");
        let args = ["--freq", "1000", "--gain-db", gs.as_str()];
        let centre = sine_gain_db("eq", 1000.0, &args);
        assert!((centre - g).abs() < 0.2, "{g} dB at 1 kHz: {centre}");
        for far in [40.0, 18_000.0] {
            let d = sine_gain_db("eq", far, &args);
            assert!(d.abs() < 0.3, "{g} dB band at {far} Hz: {d}");
        }
    }
}

#[test]
fn eq_low_shelf_at_120_hz() {
    for g in [-9.0, 6.0] {
        let gs = format!("{g}");
        let args = ["--freq", "120", "--gain-db", gs.as_str()];
        // The shelf's corner is its half-gain point; well under it the full gain.
        let corner = sine_gain_db("eq", 120.0, &args);
        assert!((corner - g / 2.0).abs() < 0.2, "{g}: corner {corner}");
        let plateau = sine_gain_db("eq", 15.0, &args);
        assert!((plateau - g).abs() < 0.2, "{g}: plateau {plateau}");
        for far in [2_000.0, 10_000.0] {
            let d = sine_gain_db("eq", far, &args);
            assert!(d.abs() < 0.1, "{g}: {far} Hz {d}");
        }
    }
}

#[test]
fn eq_high_shelf_at_8_khz() {
    for g in [-9.0, 6.0] {
        let gs = format!("{g}");
        let args = ["--freq", "8000", "--gain-db", gs.as_str()];
        let corner = sine_gain_db("eq", 8000.0, &args);
        assert!((corner - g / 2.0).abs() < 0.2, "{g}: corner {corner}");
        let plateau = sine_gain_db("eq", 22_000.0, &args);
        assert!((plateau - g).abs() < 0.3, "{g}: plateau {plateau}");
        for far in [100.0, 500.0] {
            let d = sine_gain_db("eq", far, &args);
            assert!(d.abs() < 0.1, "{g}: {far} Hz {d}");
        }
    }
}

#[test]
fn eq_at_zero_gain_is_transparent() {
    // The app sends `--gain-db 0` when no band gain is given.
    for freq in ["120", "1000", "8000"] {
        let d = sine_gain_db("eq", 1000.0, &["--freq", freq, "--gain-db", "0"]);
        assert!(d.abs() < 1e-6, "{freq}: {d}");
    }
}

#[test]
fn filter_lowpass_is_minus_3_db_at_cutoff_and_24_db_per_octave() {
    let a = ["--type", "lowpass", "--cutoff-hz", "1000"];
    let at = sine_gain_db("filter", 1000.0, &a);
    assert!((at - -3.01).abs() < 0.1, "at cutoff {at}");
    let pass = sine_gain_db("filter", 200.0, &a);
    assert!(pass.abs() < 0.05, "passband {pass}");
    let oct = sine_gain_db("filter", 2000.0, &a);
    assert!((-25.5..=-23.5).contains(&oct), "one octave up {oct}");
    let two = sine_gain_db("filter", 4000.0, &a);
    assert!((-50.0..=-47.5).contains(&two), "two octaves up {two}");
}

#[test]
fn filter_highpass_is_minus_3_db_at_cutoff_and_24_db_per_octave() {
    let a = ["--type", "highpass", "--cutoff-hz", "800"];
    let at = sine_gain_db("filter", 800.0, &a);
    assert!((at - -3.01).abs() < 0.1, "at cutoff {at}");
    let pass = sine_gain_db("filter", 6400.0, &a);
    assert!(pass.abs() < 0.05, "passband {pass}");
    let oct = sine_gain_db("filter", 400.0, &a);
    assert!((-25.5..=-23.5).contains(&oct), "one octave down {oct}");
    let two = sine_gain_db("filter", 200.0, &a);
    assert!((-50.0..=-47.5).contains(&two), "two octaves down {two}");
}

/// Frequency of a steady sine from its rising zero crossings (linearly interpolated).
fn zero_cross_hz(x: &[f32], rate: u32) -> f64 {
    let mut times = Vec::new();
    for i in 1..x.len() {
        let (a, b) = (f64::from(x[i - 1]), f64::from(x[i]));
        if a < 0.0 && b >= 0.0 {
            times.push(i as f64 - 1.0 + a / (a - b));
        }
    }
    let n = times.len() - 1;
    n as f64 * f64::from(rate) / (times[n] - times[0])
}

#[test]
fn pitch_shift_moves_the_frequency_and_keeps_the_length() {
    let rate = 44_100;
    let x = sine(rate, 440.0, -6.0, 3.0, 0.0);
    let p = write_f32("p.wav", rate, &[x.clone(), x.clone()]);
    // +-0.004 resample 1:1 (the nearest fraction), so the stretch alone leaves the output a few
    // frames long or short: it is cut or padded back to the input length.
    for st in [
        7.0f64, -12.0, 3.5, -5.0, 12.0, 24.0, -24.0, 0.01, 0.004, -0.004,
    ] {
        let sts = format!("{st}");
        let (sr, ch, y) = read(&op("pitch-shift", &p, &["--semitones", &sts]));
        assert_eq!((sr, ch), (rate, 2));
        assert_eq!(y.len(), x.len() * 2, "{st}: length");
        let l = channel(&y, 2, 0);
        // The steady middle second.
        let mid = &l[rate as usize..2 * rate as usize];
        let hz = zero_cross_hz(mid, rate);
        let want = 440.0 * 2f64.powf(st / 12.0);
        let cents = 1200.0 * (hz / want).log2();
        eprintln!("pitch-shift {st}: {hz:.3} Hz, {cents:+.3} cents");
        assert!(cents.abs() < 3.0, "{st}: {hz} Hz vs {want}, {cents} cents");
        // The level stays about the same.
        let lev = db(rms(mid) / rms(&x[rate as usize..2 * rate as usize]));
        assert!(lev.abs() < 1.5, "{st}: level {lev} dB");
        assert_eq!(
            channel(&y, 2, 1),
            l,
            "{st}: identical channels stay identical"
        );
    }
}

#[test]
fn pitch_shift_by_zero_is_a_copy() {
    let x = sine(48_000, 330.0, -6.0, 1.0, 0.0);
    let p = write_f32("p0.wav", 48_000, std::slice::from_ref(&x));
    let (_, _, y) = read(&op("pitch-shift", &p, &["--semitones", "0"]));
    assert_eq!(y, x);
}

/// Energy of `x` in `[from, to)` seconds.
fn energy(x: &[f32], rate: u32, from: f64, to: f64) -> f64 {
    let (a, b) = (
        (from * f64::from(rate)) as usize,
        ((to * f64::from(rate)) as usize).min(x.len()),
    );
    x[a..b].iter().map(|v| f64::from(*v).powi(2)).sum()
}

#[test]
fn reverb_adds_a_decaying_tail() {
    let rate = 48_000;
    // 0.5 s of noise-like chords, then 0.5 s of silence.
    let mut x = chords(rate, &[&[60, 64, 67]], 0.5, 1);
    x.resize(rate as usize, 0.0);
    let p = write_f32("rv.wav", rate, &[x.clone(), x.clone()]);
    let mut lens = Vec::new();
    for room in ["0.2", "0.5", "1"] {
        let (sr, ch, y) = read(&op(
            "reverb",
            &p,
            &["--room-size", room, "--wet-level", "0.5"],
        ));
        assert_eq!((sr, ch), (rate, 2));
        let frames = y.len() / 2;
        assert!(frames > x.len(), "{room}: no tail");
        lens.push(frames);
        let l = channel(&y, 2, 0);
        let r = channel(&y, 2, 1);
        let end = frames as f64 / f64::from(rate);
        // Sound continues after the input stops, and decays: each window quieter than the last.
        let w: Vec<f64> = (0..5)
            .map(|k| {
                let t0 = 0.55 + k as f64 * (end - 0.6) / 5.0;
                energy(&l, rate, t0, t0 + 0.05)
            })
            .collect();
        assert!(w[0] > 1e-3, "{room}: tail energy {}", w[0]);
        assert!(w.windows(2).all(|p| p[1] < p[0]), "{room}: {w:?}");
        // At the end of the file the tail is 50+ dB under its start.
        let last = energy(&l, rate, end - 0.05, end);
        eprintln!("reverb room {room}: {end:.2} s, windows {w:?}, last {last:.3e}");
        assert!(
            10.0 * (w[0] / last).log10() > 50.0,
            "{room}: {w:?} last {last}"
        );
        // Identical input channels get different (decorrelated) tails.
        let (a, b) = (&l[rate as usize..], &r[rate as usize..]);
        let dot: f64 = a
            .iter()
            .zip(b)
            .map(|(p, q)| f64::from(*p) * f64::from(*q))
            .sum();
        let corr = dot / (rms(a) * rms(b) * a.len() as f64);
        eprintln!("reverb room {room}: L/R correlation {corr:.3}");
        assert!(corr.abs() < 0.5, "{room}: correlation {corr}");
    }
    // A bigger room rings longer.
    assert!(lens[0] < lens[1] && lens[1] < lens[2], "{lens:?}");
}

#[test]
fn reverb_defaults_and_dry_only() {
    let rate = 44_100;
    let x = sine(rate, 440.0, -6.0, 0.5, 0.0);
    let p = write_f32("rv.wav", rate, std::slice::from_ref(&x));
    // Wet level 0: the input unchanged, then silence.
    let (_, _, y) = read(&op("reverb", &p, &["--wet-level", "0"]));
    assert_eq!(&y[..x.len()], &x[..]);
    assert!(y[x.len()..].iter().all(|v| *v == 0.0));
    // No flags: the documented defaults (room 0.5, wet 0.3) give the same file.
    let a = read(&op("reverb", &p, &[])).2;
    let b = read(&op(
        "reverb",
        &p,
        &["--room-size", "0.5", "--wet-level", "0.3"],
    ))
    .2;
    assert_eq!(a, b);
    // Fully wet: the dry sine is gone (the first 10 ms, before the shortest delay, is silent).
    let (_, _, w) = read(&op("reverb", &p, &["--wet-level", "1"]));
    assert!(w[..(0.01 * f64::from(rate)) as usize]
        .iter()
        .all(|v| *v == 0.0));
    assert!(rms(&w) > 0.0);
}

/// True peak of a WAV, from the tool's own `loudness` meter.
fn true_peak_dbtp(p: &Path) -> f64 {
    ok_json("loudness", p).1["true_peak_dbtp"].as_f64().unwrap()
}

#[test]
fn limit_holds_the_ceiling() {
    let rate = 48_000;
    let ceiling = 10f64.powf(-1.0 / 20.0);
    let hot = sine(rate, 997.0, 6.0, 1.0, 0.0);
    let mix: Vec<f32> = chords(rate, &[&[48, 55, 60, 64], &[45, 52, 57, 60]], 0.5, 2)
        .iter()
        .map(|v| v * 4.0)
        .collect();
    for (name, x) in [("hot", hot), ("mix", mix)] {
        let p = write_f32("lim.wav", rate, &[x.clone(), x.clone()]);
        let out = op("limit", &p, &[]);
        let (_, _, y) = read(&out);
        assert_eq!(y.len(), x.len() * 2, "{name}: length");
        let peak = y.iter().fold(0f64, |m, v| m.max(f64::from(v.abs())));
        assert!(peak <= ceiling, "{name}: sample peak {} dBFS", db(peak));
        assert!(db(peak) > -3.0, "{name}: over-limited, {} dBFS", db(peak));
        let tp = true_peak_dbtp(&out);
        eprintln!(
            "limit {name}: sample peak {:.3} dBFS, true peak {tp} dBTP",
            db(peak)
        );
        assert!(tp <= -1.0, "{name}: true peak {tp} dBTP");
    }
}

#[test]
fn limit_leaves_quiet_audio_alone() {
    let x = sine(44_100, 440.0, -12.0, 1.0, 0.0);
    let p = write_f32("q.wav", 44_100, std::slice::from_ref(&x));
    let (_, _, y) = read(&op("limit", &p, &[]));
    assert_eq!(y, x);
}

#[test]
fn ops_chain_like_the_app() {
    // Each op's output feeds the next, as process_audio does.
    let rate = 44_100;
    let x = chords(rate, &[&[57, 60, 64]], 1.0, 1);
    let mut cur = write_i16("chain.wav", rate, &[x.clone(), x.clone()]);
    for (cmd, extra) in [
        ("pitch-shift", vec!["--semitones", "-12"]),
        ("filter", vec!["--type", "highpass", "--cutoff-hz", "60"]),
        ("eq", vec!["--freq", "8000", "--gain-db", "3"]),
        ("reverb", vec!["--room-size", "0.3"]),
        ("gain", vec!["--db", "10"]),
        ("normalize", vec![]),
        ("limit", vec![]),
    ] {
        cur = op(cmd, &cur, &extra);
    }
    let (sr, ch, y) = read(&cur);
    assert_eq!((sr, ch), (rate, 2));
    assert!(y.len() / 2 > x.len());
    let peak = y.iter().fold(0f64, |m, v| m.max(f64::from(v.abs())));
    assert!(peak <= 10f64.powf(-1.0 / 20.0) && peak > 0.5);
}

#[test]
fn refusals() {
    let rate = 16_000;
    let p = write_f32("ref.wav", rate, &[sine(rate, 440.0, -6.0, 0.2, 0.0)]);
    let i = p.to_str().unwrap();
    let out = scratch("ref-out.wav");
    let o = out.to_str().unwrap();
    let io = ["--input", i, "--output", o];
    let code = |cmd: &str, extra: &[&str]| {
        let mut a = vec![cmd];
        a.extend_from_slice(&io);
        a.extend_from_slice(extra);
        let e = err_json(&a);
        assert!(!out.exists(), "{a:?} left an output");
        e["code"].as_str().unwrap().to_string()
    };
    let bad = "INVALID_ARGUMENT";
    for (cmd, extra, want) in [
        ("gain", &[][..], "MISSING_ARGUMENT"),
        ("gain", &["--db", "abc"][..], bad),
        ("gain", &["--db", "NaN"][..], bad),
        ("gain", &["--db", "inf"][..], bad),
        ("gain", &["--db", "49"][..], bad),
        ("gain", &["--db", "-97"][..], bad),
        (
            "gain",
            &["--db", "3", "--threshold", "1"][..],
            "UNKNOWN_FLAG",
        ),
        ("normalize", &["--db", "3"][..], "UNKNOWN_FLAG"),
        ("limit", &["--ceiling", "-1"][..], "UNKNOWN_FLAG"),
        ("eq", &["--freq", "500", "--gain-db", "3"][..], bad),
        ("eq", &["--freq", "1000", "--gain-db", "25"][..], bad),
        ("eq", &["--freq", "1000", "--gain-db", "-25"][..], bad),
        ("eq", &["--freq", "1000"][..], "MISSING_ARGUMENT"),
        // 8 kHz is the Nyquist frequency of this 16 kHz file.
        ("eq", &["--freq", "8000", "--gain-db", "3"][..], bad),
        (
            "filter",
            &["--type", "bandpass", "--cutoff-hz", "100"][..],
            bad,
        ),
        (
            "filter",
            &["--type", "lowpass", "--cutoff-hz", "0"][..],
            bad,
        ),
        (
            "filter",
            &["--type", "lowpass", "--cutoff-hz", "-5"][..],
            bad,
        ),
        (
            "filter",
            &["--type", "highpass", "--cutoff-hz", "8000"][..],
            bad,
        ),
        (
            "filter",
            &["--type", "highpass", "--cutoff-hz", "undefined"][..],
            bad,
        ),
        ("filter", &["--cutoff-hz", "100"][..], "MISSING_ARGUMENT"),
        ("pitch-shift", &["--semitones", "24.5"][..], bad),
        ("pitch-shift", &["--semitones", "-25"][..], bad),
        ("pitch-shift", &["--semitones", "undefined"][..], bad),
        ("reverb", &["--room-size", "1.5"][..], bad),
        ("reverb", &["--room-size", "-0.1"][..], bad),
        ("reverb", &["--wet-level", "2"][..], bad),
        ("reverb", &["--wet-level", "-1"][..], bad),
    ] {
        assert_eq!(code(cmd, extra), want, "{cmd} {extra:?}");
    }
    // Missing --output / --input.
    assert_eq!(
        err_json(&["normalize", "--input", i])["code"],
        "MISSING_ARGUMENT"
    );
    assert_eq!(
        err_json(&["limit", "--output", o])["code"],
        "MISSING_ARGUMENT"
    );
    // A missing input file.
    let absent = scratch("absent.wav");
    for cmd in ["normalize", "gain", "limit", "reverb", "pitch-shift"] {
        let mut a = vec![cmd, "--input", absent.to_str().unwrap(), "--output", o];
        if cmd == "gain" {
            a.extend_from_slice(&["--db", "1"]);
        }
        if cmd == "pitch-shift" {
            a.extend_from_slice(&["--semitones", "1"]);
        }
        assert_eq!(err_json(&a)["code"], "AUDIO_FILE_ERROR", "{cmd}");
        assert!(!out.exists());
    }
    // Writing over the input is refused (every op streams input to output).
    for (cmd, extra) in [
        ("normalize", &[][..]),
        ("gain", &["--db", "1"][..]),
        ("eq", &["--freq", "1000", "--gain-db", "1"][..]),
        ("filter", &["--type", "lowpass", "--cutoff-hz", "1000"][..]),
        ("pitch-shift", &["--semitones", "1"][..]),
        ("reverb", &[][..]),
        ("limit", &[][..]),
    ] {
        let mut a = vec![cmd, "--input", i, "--output", i];
        a.extend_from_slice(extra);
        assert_eq!(err_json(&a)["code"], bad, "{cmd}");
    }
    // The file is still intact after all of that.
    assert_eq!(read(&p).2.len(), 3200);
    // `compress` waits on its own spec.
    assert_eq!(
        err_json(&["compress", "--input", i, "--output", o])["code"],
        "UNKNOWN_COMMAND"
    );
}
