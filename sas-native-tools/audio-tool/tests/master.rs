//! `master` (census §3.13): the report `parseMasterReport` reads, the loudness target and the
//! true-peak ceiling checked by measurements written here independently of the tool (BS.1770-4
//! with its published 48 kHz coefficient tables; true peak by 16x windowed-sinc
//! interpolation), output formats, seeded dither and the refusals.

mod common;
use common::*;

use std::f64::consts::PI;
use std::path::Path;

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

/// Decode any WAV the tool writes to interleaved f64 full scale.
fn read_any(p: &Path) -> (hound::WavSpec, Vec<f64>) {
    let mut r = hound::WavReader::open(p).unwrap();
    let spec = r.spec();
    let d = match spec.sample_format {
        hound::SampleFormat::Float => r.samples::<f32>().map(|v| f64::from(v.unwrap())).collect(),
        hound::SampleFormat::Int => {
            let scale = (1u64 << (spec.bits_per_sample - 1)) as f64;
            r.samples::<i32>()
                .map(|v| f64::from(v.unwrap()) / scale)
                .collect()
        }
    };
    (spec, d)
}

fn chan(d: &[f64], channels: usize, c: usize) -> Vec<f64> {
    d.iter().skip(c).step_by(channels).copied().collect()
}

/// BS.1770-4 integrated loudness at 48 kHz from the standard's Table 1 / Table 2 coefficients.
fn lufs_48k(chans: &[Vec<f64>]) -> f64 {
    let stages = [
        (
            [
                1.535_124_859_586_97,
                -2.691_696_189_406_38,
                1.198_392_810_852_85,
            ],
            [-1.690_659_293_182_41, 0.732_480_774_215_85],
        ),
        (
            [1.0, -2.0, 1.0],
            [-1.990_047_454_833_98, 0.990_072_250_366_21],
        ),
    ];
    let weighted: Vec<Vec<f64>> = chans
        .iter()
        .map(|x| {
            let mut v = x.clone();
            for (b, a) in stages {
                let (mut x1, mut x2, mut y1, mut y2) = (0.0, 0.0, 0.0, 0.0);
                for s in v.iter_mut() {
                    let x0 = *s;
                    let y0 = b[0] * x0 + b[1] * x1 + b[2] * x2 - a[0] * y1 - a[1] * y2;
                    x2 = x1;
                    x1 = x0;
                    y2 = y1;
                    y1 = y0;
                    *s = y0;
                }
            }
            v
        })
        .collect();
    let n = weighted[0].len();
    let (block, step) = (19_200, 4_800);
    let mut powers = Vec::new();
    let mut start = 0;
    while start + block <= n {
        let p: f64 = weighted
            .iter()
            .map(|c| c[start..start + block].iter().map(|v| v * v).sum::<f64>() / block as f64)
            .sum();
        powers.push(p);
        start += step;
    }
    let l = |p: f64| -0.691 + 10.0 * p.log10();
    let abs: Vec<f64> = powers.into_iter().filter(|p| l(*p) > -70.0).collect();
    let rel = l(abs.iter().sum::<f64>() / abs.len() as f64) - 10.0;
    let kept: Vec<f64> = abs.into_iter().filter(|p| l(*p) > rel).collect();
    l(kept.iter().sum::<f64>() / kept.len() as f64)
}

/// True peak, dBTP: 16x windowed-sinc interpolation (Blackman window, 32 input taps).
fn true_peak_16x(chans: &[Vec<f64>]) -> f64 {
    const UP: usize = 16;
    const HALF: isize = 16;
    let mut peak = 0.0f64;
    let kernel: Vec<Vec<f64>> = (0..UP)
        .map(|p| {
            (-HALF + 1..=HALF)
                .map(|k| {
                    let x = k as f64 - p as f64 / UP as f64;
                    let sinc = if x == 0.0 {
                        1.0
                    } else {
                        (PI * x).sin() / (PI * x)
                    };
                    let u = (x + HALF as f64) / (2.0 * HALF as f64);
                    let w = 0.42 - 0.5 * (2.0 * PI * u).cos() + 0.08 * (4.0 * PI * u).cos();
                    sinc * w
                })
                .collect()
        })
        .collect();
    for x in chans {
        for n in 0..x.len() {
            peak = peak.max(x[n].abs());
            for k in kernel.iter().skip(1) {
                let mut acc = 0.0;
                for (t, c) in k.iter().enumerate() {
                    let idx = n as isize - (-HALF + 1 + t as isize);
                    if idx >= 0 && (idx as usize) < x.len() {
                        acc += c * x[idx as usize];
                    }
                }
                peak = peak.max(acc.abs());
            }
        }
    }
    20.0 * peak.log10()
}

/// A stereo programme at 48 kHz, 16-bit: chords with clicks (transients for the limiter),
/// `level` scales the whole thing.
fn programme(name: &str, secs: f64, level: f32) -> std::path::PathBuf {
    let rate = 48_000;
    let ch = chords(
        rate,
        &[&[60, 64, 67], &[57, 60, 64], &[53, 57, 60]],
        secs / 3.0,
        1,
    );
    let ck = clicks(rate, 120.0, secs);
    let n = ch.len().min(ck.len());
    let l: Vec<f32> = (0..n)
        .map(|i| level * (0.6 * ch[i] + 0.9 * ck[i]))
        .collect();
    let r: Vec<f32> = (0..n)
        .map(|i| level * (0.5 * ch[i] - 0.7 * ck[i]))
        .collect();
    write_i16(name, rate, &[l, r])
}

struct Mastered {
    line: String,
    v: serde_json::Value,
    spec: hound::WavSpec,
    data: Vec<f64>,
    bytes: Vec<u8>,
}

fn master(input: &Path, extra: &[&str]) -> Mastered {
    let o = scratch("master-out.wav");
    let mut args = vec!["master", "--in", s(input), "--out", s(&o)];
    args.extend_from_slice(extra);
    let r = run(&args);
    assert_eq!(r.code, 0, "master failed: {}", r.stderr);
    assert!(r.stderr.is_empty(), "stderr: {}", r.stderr);
    assert_eq!(r.stdout.trim().lines().count(), 1);
    let line = r.stdout.trim().to_string();
    let v = serde_json::from_str(&line).unwrap();
    let (spec, data) = read_any(&o);
    let bytes = std::fs::read(&o).unwrap();
    let _ = std::fs::remove_file(&o);
    Mastered {
        line,
        v,
        spec,
        data,
        bytes,
    }
}

fn app_args(target: &str, ceiling: &str, bits: &str, seed: &str) -> Vec<String> {
    let dither = if bits == "32f" { "none" } else { "tpdf" };
    [
        "--target-lufs",
        target,
        "--ceiling-dbtp",
        ceiling,
        "--bit-depth",
        bits,
        "--dither",
        dither,
        "--seed",
        seed,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

fn master_app(input: &Path, target: &str, ceiling: &str, bits: &str, seed: &str) -> Mastered {
    let a = app_args(target, ceiling, bits, seed);
    let refs: Vec<&str> = a.iter().map(String::as_str).collect();
    master(input, &refs)
}

fn check_target(m: &Mastered, target: f64, ceiling: f64) {
    let chans: Vec<Vec<f64>> = (0..2).map(|c| chan(&m.data, 2, c)).collect();
    let lufs = lufs_48k(&chans);
    let tp = true_peak_16x(&chans);
    eprintln!("measured {lufs:.3} LUFS, {tp:.3} dBTP; report {}", m.line);
    assert!(
        (lufs - target).abs() <= 0.5,
        "independent loudness {lufs} vs target {target}"
    );
    assert!(
        tp <= ceiling + 0.1,
        "independent true peak {tp} over {ceiling}"
    );
    let out = &m.v["output"];
    let rep_lufs = out["integrated_lufs"].as_f64().unwrap();
    assert!((rep_lufs - target).abs() <= 0.1, "report {rep_lufs}");
    assert!(
        (rep_lufs - lufs).abs() <= 0.1,
        "report {rep_lufs} vs independent {lufs}"
    );
    assert!(out["true_peak_dbtp"].as_f64().unwrap() <= ceiling);
}

#[test]
fn streaming_preset_contract_and_target() {
    let p = programme("m-stream.wav", 9.0, 0.25);
    let m = master_app(&p, "-14", "-1", "24", "0");
    assert_keys_in_order(
        &m.line,
        &m.v,
        &[
            "type",
            "success",
            "elapsed_ms",
            "input",
            "output",
            "applied",
            "warnings",
        ],
    );
    assert_eq!(m.v["type"], "master");
    assert_eq!(m.v["success"], true);
    assert!(m.v["elapsed_ms"].as_u64().is_some());
    let side_keys = [
        "path",
        "integrated_lufs",
        "lra",
        "true_peak_dbtp",
        "sample_peak_dbfs",
        "plr_db",
        "duration_s",
        "sample_rate",
        "channels",
        "bit_depth",
        "sample_format",
    ];
    for k in ["input", "output"] {
        let side = m.v[k].as_object().unwrap();
        let mut got: Vec<&str> = side.keys().map(String::as_str).collect();
        got.sort_unstable();
        let mut want = side_keys.to_vec();
        want.sort_unstable();
        assert_eq!(got, want, "{k} keys");
        assert_eq!(side["sample_rate"], 48_000);
        assert_eq!(side["channels"], 2);
        assert_eq!(side["duration_s"], 9.0);
        assert!(side["lra"].as_f64().is_some(), "{k} lra over 3 s");
    }
    assert_eq!(m.v["input"]["path"], s(&p));
    assert_eq!(m.v["input"]["bit_depth"], 16);
    assert_eq!(m.v["input"]["sample_format"], "pcm");
    assert_eq!(m.v["output"]["bit_depth"], 24);
    assert_eq!(m.v["output"]["sample_format"], "pcm");
    let a = m.v["applied"].as_object().unwrap();
    for k in [
        "target_lufs",
        "ceiling_dbtp",
        "pre_gain_db",
        "trim_db",
        "max_gain_reduction_db",
        "mean_gain_reduction_db",
        "limiting_time_pct",
        "iterations",
        "oversampling",
        "dither",
        "seed",
        "release_mode",
        "release_ms",
        "lookahead_ms",
    ] {
        assert!(a.contains_key(k), "applied.{k}");
        assert!(!a[k].is_null(), "applied.{k} null");
    }
    assert_eq!(a["target_lufs"], -14.0);
    assert_eq!(a["ceiling_dbtp"], -1.0);
    assert_eq!(a["oversampling"], 4);
    assert_eq!(a["dither"], "tpdf");
    assert_eq!(a["seed"], 0);
    assert!(a["iterations"].as_u64().unwrap() >= 2);
    assert!(m.v["warnings"].is_array());
    assert_eq!(m.spec.bits_per_sample, 24);
    assert_eq!(m.spec.sample_format, hound::SampleFormat::Int);
    assert_eq!(m.spec.sample_rate, 48_000);
    assert_eq!(m.data.len(), 9 * 48_000 * 2);
    check_target(&m, -14.0, -1.0);
}

#[test]
fn loud_preset_limits_hard_and_holds_the_ceiling() {
    let p = programme("m-loud.wav", 9.0, 0.25);
    let m = master_app(&p, "-9", "-1", "16", "0");
    assert_eq!(m.spec.bits_per_sample, 16);
    assert_eq!(m.v["output"]["bit_depth"], 16);
    let a = &m.v["applied"];
    assert!(
        a["max_gain_reduction_db"].as_f64().unwrap() > 1.0,
        "{}",
        m.line
    );
    assert!(a["limiting_time_pct"].as_f64().unwrap() > 0.0);
    check_target(&m, -9.0, -1.0);
}

#[test]
fn float_output_is_undithered_32f() {
    let p = programme("m-float.wav", 6.0, 0.25);
    let m = master_app(&p, "-14", "-1", "32f", "0");
    assert_eq!(m.spec.bits_per_sample, 32);
    assert_eq!(m.spec.sample_format, hound::SampleFormat::Float);
    assert_eq!(m.v["output"]["bit_depth"], 32);
    assert_eq!(m.v["output"]["sample_format"], "float");
    assert_eq!(m.v["applied"]["dither"], "none");
    check_target(&m, -14.0, -1.0);
}

#[test]
fn same_seed_same_bytes_other_seed_other_dither() {
    let p = programme("m-seed.wav", 4.0, 0.25);
    let a = master_app(&p, "-14", "-1", "16", "5");
    let b = master_app(&p, "-14", "-1", "16", "5");
    let c = master_app(&p, "-14", "-1", "16", "6");
    assert_eq!(a.bytes, b.bytes);
    assert_ne!(a.bytes, c.bytes);
    assert_eq!(c.v["applied"]["seed"], 6);
    // Only the dither differs: at most a couple of LSB apart.
    let lsb = 1.0 / 32768.0;
    let max = a
        .data
        .iter()
        .zip(&c.data)
        .map(|(x, y)| (x - y).abs())
        .fold(0.0, f64::max);
    assert!(max <= 2.0 * lsb + 1e-12, "{max}");
}

#[test]
fn a_quiet_sine_is_only_gained() {
    let x = sine(48_000, 997.0, -30.0, 5.0, 0.0);
    let p = write_f32("m-quiet.wav", 48_000, &[x.clone(), x]);
    let m = master_app(&p, "-14", "-1", "32f", "0");
    let a = &m.v["applied"];
    assert_eq!(a["limiting_time_pct"], 0.0, "{}", m.line);
    assert_eq!(a["max_gain_reduction_db"], 0.0);
    assert!(a["trim_db"].as_f64().unwrap().abs() < 0.05);
    // Pure gain: the output is the input times one constant.
    let chans: Vec<Vec<f64>> = (0..2).map(|c| chan(&m.data, 2, c)).collect();
    let lufs = lufs_48k(&chans);
    assert!((lufs + 14.0).abs() < 0.1, "{lufs}");
    let pre = a["pre_gain_db"].as_f64().unwrap();
    let want = 10f64.powf(-30.0 / 20.0) * 10f64.powf(pre / 20.0);
    let peak = chans[0].iter().fold(0.0f64, |m, v| m.max(v.abs()));
    assert!((peak / want - 1.0).abs() < 0.01, "{peak} vs {want}");
}

#[test]
fn unreachable_target_warns_and_still_holds_the_ceiling() {
    let p = programme("m-miss.wav", 5.0, 0.25);
    let m = master_app(&p, "-1", "-20", "24", "0");
    let codes: Vec<&str> = m.v["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["code"].as_str().unwrap())
        .collect();
    assert!(codes.contains(&"TARGET_MISSED"), "{codes:?}");
    assert!(codes.contains(&"HEAVY_LIMITING"), "{codes:?}");
    for w in m.v["warnings"].as_array().unwrap() {
        assert!(!w["message"].as_str().unwrap().is_empty());
    }
    let chans: Vec<Vec<f64>> = (0..2).map(|c| chan(&m.data, 2, c)).collect();
    assert!(true_peak_16x(&chans) <= -20.0 + 0.1);
}

#[test]
fn short_input_is_steered_ungated() {
    let x = sine(48_000, 440.0, -20.0, 0.3, 0.0);
    let p = write_f32("m-short.wav", 48_000, &[x]);
    let m = master_app(&p, "-14", "-1", "24", "0");
    let codes: Vec<&str> = m.v["warnings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["code"].as_str().unwrap())
        .collect();
    assert!(codes.contains(&"SHORT_INPUT"), "{codes:?}");
    let l = m.v["output"]["integrated_lufs"].as_f64().unwrap();
    assert!((l + 14.0).abs() <= 0.1, "{l}");
    assert!(m.v["output"]["lra"].is_null());
}

fn refused(args: &[&str], code: &str) -> serde_json::Value {
    let e = err_json(args);
    assert_eq!(e["type"], "error", "{e}");
    assert_eq!(e["code"], code, "{args:?}: {e}");
    assert!(!e["message"].as_str().unwrap().is_empty());
    e
}

#[test]
fn refusals() {
    let p = programme("m-ref.wav", 1.0, 0.25);
    let i = s(&p);
    let out = scratch("m-ref-out.wav");
    let o = s(&out);
    let base = |extra: &[&'static str]| -> Vec<String> {
        let mut v: Vec<String> = ["master", "--in", i, "--out", o]
            .iter()
            .map(|s| s.to_string())
            .collect();
        v.extend(extra.iter().map(|s| s.to_string()));
        v
    };
    let cases: &[(&[&str], &str)] = &[
        (&["--target-lufs", "loud"], "INVALID_NUMBER"),
        (&["--ceiling-dbtp", "nan"], "INVALID_NUMBER"),
        (&["--seed", "-1"], "INVALID_NUMBER"),
        (&["--seed", "1.5"], "INVALID_NUMBER"),
        (&["--target-lufs", "-0.5"], "INVALID_ARGUMENT"),
        (&["--target-lufs", "-61"], "INVALID_ARGUMENT"),
        (&["--ceiling-dbtp", "0.5"], "INVALID_ARGUMENT"),
        (&["--ceiling-dbtp", "-21"], "INVALID_ARGUMENT"),
        (&["--bit-depth", "32"], "INVALID_ARGUMENT"),
        (&["--bit-depth", "20"], "INVALID_ARGUMENT"),
        (&["--dither", "rect"], "INVALID_ARGUMENT"),
        (&["--dither", "none"], "INVALID_ARGUMENT"),
        (
            &["--bit-depth", "16", "--dither", "none"],
            "INVALID_ARGUMENT",
        ),
        (&["--input", "x"], "UNKNOWN_FLAG"),
        (&["stray"], "INVALID_ARGUMENT"),
    ];
    for (extra, code) in cases {
        let a = base(extra);
        let refs: Vec<&str> = a.iter().map(String::as_str).collect();
        refused(&refs, code);
        assert!(!out.exists(), "{extra:?} wrote an output");
    }
    refused(&["master", "--out", o], "MISSING_ARGUMENT");
    refused(&["master", "--in", i], "MISSING_ARGUMENT");
    refused(&["master", "--in", i, "--out", i], "INVALID_ARGUMENT");
    let missing = scratch("m-missing.wav");
    refused(
        &["master", "--in", s(&missing), "--out", o],
        "AUDIO_FILE_ERROR",
    );
    let silent = write_f32("m-silent.wav", 48_000, &[vec![0.0; 48_000]]);
    refused(&["master", "--in", s(&silent), "--out", o], "SILENT_INPUT");
    let empty = write_f32("m-empty.wav", 48_000, &[vec![]]);
    refused(&["master", "--in", s(&empty), "--out", o], "EMPTY_INPUT");
    assert!(!out.exists());
}
