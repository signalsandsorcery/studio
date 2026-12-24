//! `convert` (census §3.14): float32 output at the new rate with the duration kept, and
//! band-limited quality measured against the analytic signal: conversion error, passband
//! flatness, alias and image rejection. Plus the refusal codes the export caller feature-detects.

mod common;
use common::*;

use std::f64::consts::PI;
use std::path::Path;

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

fn read_wav(p: &Path) -> (hound::WavSpec, Vec<f32>) {
    let mut r = hound::WavReader::open(p).unwrap();
    let spec = r.spec();
    let d = r.samples::<f32>().map(Result::unwrap).collect();
    (spec, d)
}

/// Run convert; the reply line, its JSON, and the output WAV.
fn convert(
    input: &Path,
    rate: u32,
    extra: &[&str],
) -> (String, serde_json::Value, hound::WavSpec, Vec<f32>) {
    let o = scratch("convert-out.wav");
    let r_s = rate.to_string();
    let mut args = vec![
        "convert",
        "--input",
        s(input),
        "--output",
        s(&o),
        "--sample-rate",
        &r_s,
        "--bit-depth",
        "32",
    ];
    args.extend_from_slice(extra);
    let r = run(&args);
    assert_eq!(r.code, 0, "convert failed: {}", r.stderr);
    assert!(r.stderr.is_empty(), "stderr: {}", r.stderr);
    assert_eq!(r.stdout.trim().lines().count(), 1);
    let line = r.stdout.trim().to_string();
    let v = serde_json::from_str(&line).unwrap();
    let (spec, d) = read_wav(&o);
    let _ = std::fs::remove_file(&o);
    (line, v, spec, d)
}

fn chan(d: &[f32], channels: usize, c: usize) -> Vec<f32> {
    d.iter().skip(c).step_by(channels).copied().collect()
}

fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|v| f64::from(*v).powi(2)).sum::<f64>() / x.len().max(1) as f64).sqrt()
}

/// Error of `y` (at `rate`) against the ideal sine `amp * sin(2 pi hz t)`, dB relative to the
/// sine's RMS, over the middle (50 ms trimmed each end).
fn error_db(y: &[f32], rate: u32, hz: f64, amp: f64) -> f64 {
    let skip = (0.05 * f64::from(rate)) as usize;
    let mut e = 0.0f64;
    let mut n = 0usize;
    for (i, v) in y.iter().enumerate().take(y.len() - skip).skip(skip) {
        let want = amp * (2.0 * PI * hz * i as f64 / f64::from(rate)).sin();
        e += (f64::from(*v) - want).powi(2);
        n += 1;
    }
    let e_rms = (e / n as f64).sqrt();
    20.0 * (e_rms / (amp / 2f64.sqrt())).log10()
}

/// Level of `y`'s middle relative to `amp / sqrt(2)`, dB.
fn level_db(y: &[f32], rate: u32, amp: f64) -> f64 {
    let skip = (0.05 * f64::from(rate)) as usize;
    20.0 * (rms(&y[skip..y.len() - skip]) / (amp / 2f64.sqrt())).log10()
}

const AMP_DB: f64 = -6.0;

fn amp() -> f64 {
    10f64.powf(AMP_DB / 20.0)
}

#[test]
fn contract_length_and_format() {
    let x = sine(44_100, 1000.0, AMP_DB, 1.0, 0.0);
    let p = write_f32("cv-contract.wav", 44_100, &[x.clone(), x]);
    for extra in [&[][..], &["--quality", "best"][..]] {
        let (line, v, spec, d) = convert(&p, 48_000, extra);
        assert_keys_in_order(
            &line,
            &v,
            &[
                "type",
                "success",
                "output",
                "sample_rate",
                "input_sample_rate",
                "channels",
                "bit_depth",
                "quality",
                "duration_seconds",
            ],
        );
        assert_eq!(v["type"], "convert");
        assert_eq!(v["success"], true);
        assert_eq!(v["sample_rate"], 48_000);
        assert_eq!(v["input_sample_rate"], 44_100);
        assert_eq!(v["channels"], 2);
        assert_eq!(v["bit_depth"], 32);
        assert_eq!(v["quality"], "best");
        assert_eq!(v["duration_seconds"], 1.0);
        assert_eq!(spec.sample_rate, 48_000);
        assert_eq!(spec.channels, 2);
        assert_eq!(spec.bits_per_sample, 32);
        assert_eq!(spec.sample_format, hound::SampleFormat::Float);
        assert_eq!(d.len(), 2 * 48_000);
    }
    // Without --bit-depth the output is float32 too.
    let o = scratch("cv-nobits.wav");
    let r = run(&[
        "convert",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--sample-rate",
        "22050",
    ]);
    assert_eq!(r.code, 0, "{}", r.stderr);
    let (spec, d) = read_wav(&o);
    assert_eq!(spec.sample_format, hound::SampleFormat::Float);
    assert_eq!(d.len(), 2 * 22_050);
}

#[test]
fn odd_lengths_round_the_duration() {
    // 1001 frames at 48 kHz -> round(1001 * 44100 / 48000) = round(919.66) = 920.
    let x = sine(48_000, 500.0, AMP_DB, 1001.0 / 48_000.0, 0.0);
    let p = write_i16("cv-odd.wav", 48_000, &[x]);
    let (_, _, _, d) = convert(&p, 44_100, &[]);
    assert_eq!(d.len(), 920);
}

#[test]
fn conversion_error_is_tiny_on_common_pairs() {
    // Each pair, a 1 kHz tone: error against the analytic tone at the new rate.
    for (a, b) in [
        (44_100u32, 48_000u32),
        (48_000, 44_100),
        (44_100, 96_000),
        (96_000, 44_100),
        (48_000, 96_000),
        (22_050, 48_000),
    ] {
        let x = sine(a, 1000.0, AMP_DB, 0.5, 0.0);
        let p = write_f32("cv-err.wav", a, &[x]);
        let (_, _, _, y) = convert(&p, b, &[]);
        let e = error_db(&y, b, 1000.0, amp());
        eprintln!("{a}->{b}: 1 kHz error {e:.1} dB");
        assert!(e < -135.0, "{a}->{b}: error {e} dB");
    }
}

#[test]
fn passband_is_flat_to_twenty_khz() {
    for (a, b) in [(44_100u32, 48_000u32), (48_000, 44_100), (96_000, 44_100)] {
        for hz in [20.0, 1000.0, 10_000.0, 20_000.0] {
            let x = sine(a, hz, AMP_DB, 0.5, 0.0);
            let p = write_f32("cv-flat.wav", a, &[x]);
            let (_, _, _, y) = convert(&p, b, &[]);
            let l = level_db(&y, b, amp());
            let e = error_db(&y, b, hz, amp());
            eprintln!("{a}->{b} {hz} Hz: level {l:+.5} dB, error {e:.1} dB");
            assert!(l.abs() < 0.001, "{a}->{b} {hz} Hz: level {l} dB");
            // 20 Hz and 20 kHz fit fewer whole cycles in the window; the error bound still
            // shows the tone is reproduced, not just its level.
            assert!(e < -130.0, "{a}->{b} {hz} Hz: error {e} dB");
        }
    }
}

#[test]
fn content_above_the_new_nyquist_is_removed() {
    // 48 kHz -> 44.1 kHz: a 23 kHz tone would alias to 21.1 kHz.
    let x = sine(48_000, 23_000.0, AMP_DB, 0.5, 0.0);
    let p = write_f32("cv-alias.wav", 48_000, &[x]);
    let (_, _, _, y) = convert(&p, 44_100, &[]);
    let l = level_db(&y, 44_100, amp());
    eprintln!("23 kHz at 48k -> 44.1k: {l:.1} dB");
    assert!(l < -130.0, "alias level {l} dB");
}

#[test]
fn upsampling_leaves_no_images() {
    // 44.1 kHz -> 96 kHz, 15 kHz tone: images at 29.1 kHz and up would show as error.
    let x = sine(44_100, 15_000.0, AMP_DB, 0.5, 0.0);
    let p = write_f32("cv-image.wav", 44_100, &[x]);
    let (_, _, _, y) = convert(&p, 96_000, &[]);
    let e = error_db(&y, 96_000, 15_000.0, amp());
    eprintln!("15 kHz 44.1k -> 96k: error {e:.1} dB");
    assert!(e < -130.0, "error {e} dB");
}

#[test]
fn an_odd_ratio_uses_the_blended_table_and_stays_clean() {
    // 44100 -> 44101 reduces to 44101/44100, too many phases to tabulate exactly.
    let x = sine(44_100, 1000.0, AMP_DB, 0.5, 0.0);
    let p = write_f32("cv-oddratio.wav", 44_100, &[x]);
    let (_, _, _, y) = convert(&p, 44_101, &[]);
    assert_eq!(
        y.len(),
        (22_050.0f64 * 44_101.0 / 44_100.0).round() as usize
    );
    let e = error_db(&y, 44_101, 1000.0, amp());
    eprintln!("44100 -> 44101: error {e:.1} dB");
    assert!(e < -130.0, "error {e} dB");
}

#[test]
fn channels_are_converted_independently_and_overs_survive() {
    let (a, b) = (44_100u32, 48_000u32);
    let l = sine(a, 440.0, AMP_DB, 0.5, 0.0);
    let r = sine(a, 3000.0, AMP_DB, 0.5, 1.0);
    // A full-scale tone at a quarter of the rate, sampled 45 degrees off its peaks: every
    // sample is +-0.7071 * 1.4142 = 1.0, and the true peaks between them are 1.414.
    let hot: Vec<f32> = (0..a as usize / 2)
        .map(|i| (2f64.sqrt() * (PI / 2.0 * i as f64 + PI / 4.0).sin()) as f32)
        .collect();
    let p = write_f32("cv-chan.wav", a, &[l, r, hot]);
    let (_, _, spec, y) = convert(&p, b, &[]);
    assert_eq!(spec.channels, 3);
    let el = error_db(&chan(&y, 3, 0), b, 440.0, amp());
    // Right: sin(2 pi 3000 t + 1).
    let yr = chan(&y, 3, 1);
    let skip = (0.05 * f64::from(b)) as usize;
    let mut e = 0.0;
    for (i, v) in yr.iter().enumerate().take(yr.len() - skip).skip(skip) {
        let want = amp() * (2.0 * PI * 3000.0 * i as f64 / f64::from(b) + 1.0).sin();
        e += (f64::from(*v) - want).powi(2);
    }
    let er = 20.0 * ((e / (yr.len() - 2 * skip) as f64).sqrt() / (amp() / 2f64.sqrt())).log10();
    assert!(el < -130.0 && er < -130.0, "left {el} dB, right {er} dB");
    let peak = chan(&y, 3, 2)[skip..yr.len() - skip]
        .iter()
        .fold(0.0f32, |m, v| m.max(v.abs()));
    assert!(peak > 1.3, "inter-sample overs kept unclamped, peak {peak}");
}

#[test]
fn same_rate_copies_samples_exactly() {
    let x: Vec<f32> = (0..1000)
        .map(|i| ((i * 37) % 200) as f32 / 100.0 - 1.0)
        .collect();
    let p = write_f32("cv-same.wav", 48_000, std::slice::from_ref(&x));
    let (_, _, _, y) = convert(&p, 48_000, &["--quality", "best"]);
    assert_eq!(y, x);
}

#[test]
fn refusals() {
    let p = write_f32("cv-in.wav", 44_100, &[sine(44_100, 440.0, -12.0, 0.2, 0.0)]);
    let o = scratch("cv-never.wav");
    let base = || -> Vec<String> {
        [
            "convert",
            "--input",
            s(&p),
            "--output",
            s(&o),
            "--sample-rate",
            "48000",
            "--bit-depth",
            "32",
        ]
        .iter()
        .map(|a| a.to_string())
        .collect()
    };
    let code = |args: &[String]| -> String {
        let a: Vec<&str> = args.iter().map(String::as_str).collect();
        let v = err_json(&a);
        assert_eq!(v["type"], "error");
        assert_eq!(v["severity"], "error");
        assert!(v["message"].as_str().unwrap().len() > 3);
        v["code"].as_str().unwrap().to_string()
    };
    let with = |extra: &[&str]| {
        let mut a = base();
        a.extend(extra.iter().map(|s| s.to_string()));
        a
    };
    // The export caller's feature detection: an unknown quality and an unknown flag.
    for q in ["fast", "medium", "BEST", ""] {
        assert_eq!(code(&with(&["--quality", q])), "INVALID_QUALITY", "{q}");
    }
    assert_eq!(code(&with(&["--dither", "tpdf"])), "UNKNOWN_FLAG");
    // Rates and depths.
    let mut a = base();
    for bad in ["abc", "0", "7999", "384001", "48000.5", "-48000"] {
        a[6] = bad.to_string();
        assert_eq!(code(&a), "INVALID_ARGUMENT", "rate {bad}");
    }
    let mut a = base();
    for bad in ["16", "24", "32f"] {
        a[8] = bad.to_string();
        assert_eq!(code(&a), "INVALID_ARGUMENT", "bit depth {bad}");
    }
    assert_eq!(code(&base()[..5]), "MISSING_ARGUMENT");
    // Missing input: AUDIO_FILE_ERROR, nothing written.
    let mut a = base();
    a[2] = s(&scratch("missing.wav")).to_string();
    assert_eq!(code(&a), "AUDIO_FILE_ERROR");
    assert!(!o.exists());
    // Output over the input is refused and the input is untouched.
    let before = std::fs::read(&p).unwrap();
    let mut a = base();
    a[4] = s(&p).to_string();
    assert_eq!(code(&a), "INVALID_ARGUMENT");
    assert_eq!(std::fs::read(&p).unwrap(), before);
}

#[test]
fn a_rate_no_sound_has_is_refused_before_any_work() {
    let p = write_f32("cv-rate.wav", 8_000, &[sine(8_000, 440.0, -12.0, 0.1, 0.0)]);
    let whole = std::fs::read(&p).unwrap();
    let at = whole.windows(4).position(|w| w == b"fmt ").unwrap() + 12;
    let o = scratch("cv-rate-out.wav");
    for rate in [0u32, 1, 999, 1_536_001, 1_000_000_000] {
        let mut bytes = whole.clone();
        bytes[at..at + 4].copy_from_slice(&rate.to_le_bytes());
        // Its bytes in a second, one channel of 32 bits, so that nothing else is wrong with the header.
        bytes[at + 4..at + 8].copy_from_slice(&rate.wrapping_mul(4).to_le_bytes());
        std::fs::write(&p, bytes).unwrap();
        let v = err_json(&[
            "convert",
            "--input",
            s(&p),
            "--output",
            s(&o),
            "--sample-rate",
            "48000",
            "--bit-depth",
            "32",
        ]);
        assert_eq!(v["code"], "AUDIO_FILE_ERROR", "{rate}");
        assert!(
            v["message"]
                .as_str()
                .unwrap()
                .contains(&format!("{rate} Hz")),
            "{v}"
        );
        assert!(!o.exists());
    }
}

#[test]
fn corrupt_input_leaves_no_output() {
    let p = write_f32(
        "cv-cut.wav",
        44_100,
        &[sine(44_100, 440.0, -12.0, 1.0, 0.0)],
    );
    let mut bytes = std::fs::read(&p).unwrap();
    bytes.truncate(bytes.len() - 2);
    std::fs::write(&p, bytes).unwrap();
    let o = scratch("cv-cut-out.wav");
    let v = err_json(&[
        "convert",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--sample-rate",
        "48000",
    ]);
    assert_eq!(v["code"], "AUDIO_FILE_ERROR");
    assert!(!o.exists(), "partial output removed");
}
