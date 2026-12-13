//! Peak memory of the analysis commands, `trim-range`, `time-stretch`, `convert`, `master`, the `process_audio` ops (and `vox`, below) on a 3-minute 48 kHz stereo file: every command streams
//! the decode, so the child's max RSS stays far under the decoded size (~69 MB as f32).
//! Measured with `wait4`, which reports the rusage of that one child (not of every child the
//! test process reaped, as `RUSAGE_CHILDREN` would).
//!
//! Two Linux traps, both handled here:
//! - At `exec`, Linux folds the old address space's high-water RSS into the new program's
//!   `ru_maxrss`; spawned through vfork that old address space is the TEST process's. So the test
//!   process never holds the fixture: it is generated and written in one-second chunks.
//! - Whatever the harness still contributes is the same for every command, so the bound applies to
//!   each command's RSS minus a `ping` baseline (a command that reads nothing).
#![cfg(unix)]

mod common;
use common::*;

use std::process::{Command, Stdio};

/// Bound per command over the `ping` baseline, bytes. Measured (release, macOS arm64): analyze ~11 MB, detect-key ~3 MB,
/// loudness ~2 MB, onset ~3 MB; the file's decoded f32 alone is 69 MB.
const BOUND: i64 = 64 * 1024 * 1024;

/// Bound for `time-stretch`, which streams input to output holding a few 35 ms frames.
const STRETCH_BOUND: i64 = 16 * 1024 * 1024;

/// Bound for `convert`, which streams input to output holding one kernel of input and its
/// coefficient table (under 1 MB for these pairs).
const CONVERT_BOUND: i64 = 16 * 1024 * 1024;

/// Bound for `master`, which streams every pass: the limiter holds 5 ms plus 8 frames, the meter
/// one running sum per 100 ms per channel.
const MASTER_BOUND: i64 = 16 * 1024 * 1024;

/// Bound for the `process_audio` ops, which stream input to output: `normalize` holds one frame,
/// `reverb` its eight delay lines (under 0.2 s each), `pitch-shift` the stretcher's few 35 ms
/// frames, one resampler kernel and its coefficient table (under ~4 MB).
const PROCESS_BOUND: i64 = 16 * 1024 * 1024;

/// Bound for `vox`, which holds its whole line (60 s mono f32 here, 10.6 MB) plus one fragment
/// and the decoded syllable WAVs.
const VOX_BOUND: i64 = 48 * 1024 * 1024;

/// Bound for `trim-range`, which holds only its range (half the whole file's decoded size).
const RANGE_BOUND: i64 = 32 * 1024 * 1024;

// The child is reaped by wait4 below, which std's Child cannot see.
#[allow(clippy::zombie_processes)]
fn max_rss_bytes(args: &[&str]) -> i64 {
    let child = Command::new(env!("CARGO_BIN_EXE_sas-audio-tool"))
        .args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id() as libc::pid_t;
    let mut status = 0;
    // SAFETY: rusage is plain data; wait4 fills it for the child we just spawned and own.
    let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
    let r = unsafe { libc::wait4(pid, &mut status, 0, &mut ru) };
    assert_eq!(r, pid, "wait4");
    assert!(
        libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0,
        "{args:?} failed"
    );
    // ru_maxrss is bytes on macOS and kilobytes on Linux.
    if cfg!(target_os = "macos") {
        ru.ru_maxrss as i64
    } else {
        ru.ru_maxrss as i64 * 1024
    }
}

/// Writes `secs` of 16-bit stereo (a 120 BPM click over a C4 sine at -18 dBFS) one second at a
/// time, so the test process's own RSS stays small.
fn write_streamed(name: &str, rate: u32, secs: u32) -> std::path::PathBuf {
    let path = scratch(name);
    let spec = hound::WavSpec {
        channels: 2,
        sample_rate: rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(&path, spec).unwrap();
    // One second of 120 BPM clicks repeats exactly (two beats per second).
    let beat = clicks(rate, 120.0, 1.0);
    for s in 0..secs {
        let tone = sine(
            rate,
            261.63,
            -18.0,
            1.0,
            2.0 * std::f64::consts::PI * 261.63 * f64::from(s),
        );
        for (b, t) in beat.iter().zip(&tone) {
            let v = (f64::from(b * 0.5 + t) * 32767.0)
                .round()
                .clamp(-32768.0, 32767.0) as i16;
            w.write_sample(v).unwrap();
            w.write_sample(v).unwrap();
        }
    }
    w.finalize().unwrap();
    path
}

#[test]
fn analysis_peak_rss_on_three_minutes_of_48k_stereo() {
    let p = write_streamed("three-minutes.wav", 48_000, 180);
    let path = p.to_str().unwrap();
    let ping = max_rss_bytes(&["ping"]);
    eprintln!("ping (baseline): max RSS {:.1} MB", ping as f64 / 1e6);
    for cmd in ["analyze", "detect-key", "loudness", "onset"] {
        let rss = max_rss_bytes(&[cmd, "--input", path]);
        let own = rss - ping;
        eprintln!(
            "{cmd}: max RSS {:.1} MB, {:.1} MB over ping",
            rss as f64 / 1e6,
            own as f64 / 1e6
        );
        assert!(
            own < BOUND,
            "{cmd}: max RSS {rss} bytes, {own} over the ping baseline {ping}, bound {BOUND}"
        );
    }
    // trim-range keeps only its range while decoding: 4 bars at 120 bpm from the middle of the
    // file (8 s, ~3 MB as f32), in both forms.
    let out = scratch("range-out.wav");
    let o = out.to_str().unwrap();
    let base = [
        "trim-range",
        "--input",
        path,
        "--output",
        o,
        "--bpm",
        "120",
        "--meter",
        "4",
    ];
    for form in [
        ["--start-sample", "4320000", "--duration-samples", "384000"],
        ["--start-beat", "0", "--duration-beats", "16"],
    ] {
        let mut args = base.to_vec();
        args.extend_from_slice(&form);
        let rss = max_rss_bytes(&args);
        let own = rss - ping;
        eprintln!(
            "trim-range {}: max RSS {:.1} MB, {:.1} MB over ping",
            form[0],
            rss as f64 / 1e6,
            own as f64 / 1e6
        );
        assert!(
            own < RANGE_BOUND,
            "trim-range: max RSS {rss} bytes, {own} over the ping baseline {ping}, bound {RANGE_BOUND}"
        );
    }
    for (src, tgt) in [("120", "132"), ("120", "100")] {
        let rss = max_rss_bytes(&[
            "time-stretch",
            "--input",
            path,
            "--output",
            o,
            "--source-bpm",
            src,
            "--target-bpm",
            tgt,
        ]);
        let own = rss - ping;
        eprintln!(
            "time-stretch {src}->{tgt}: max RSS {:.1} MB, {:.1} MB over ping",
            rss as f64 / 1e6,
            own as f64 / 1e6
        );
        assert!(
            own < STRETCH_BOUND,
            "time-stretch: max RSS {rss} bytes, {own} over the ping baseline {ping}, bound {STRETCH_BOUND}"
        );
    }
    for rate in ["44100", "96000"] {
        let rss = max_rss_bytes(&[
            "convert",
            "--input",
            path,
            "--output",
            o,
            "--sample-rate",
            rate,
            "--bit-depth",
            "32",
            "--quality",
            "best",
        ]);
        let own = rss - ping;
        eprintln!(
            "convert -> {rate}: max RSS {:.1} MB, {:.1} MB over ping",
            rss as f64 / 1e6,
            own as f64 / 1e6
        );
        assert!(
            own < CONVERT_BOUND,
            "convert: max RSS {rss} bytes, {own} over the ping baseline {ping}, bound {CONVERT_BOUND}"
        );
    }
    for bits in ["24", "32f"] {
        let dither = if bits == "32f" { "none" } else { "tpdf" };
        let rss = max_rss_bytes(&[
            "master",
            "--in",
            path,
            "--out",
            o,
            "--target-lufs",
            "-14",
            "--ceiling-dbtp",
            "-1",
            "--bit-depth",
            bits,
            "--dither",
            dither,
            "--seed",
            "0",
        ]);
        let own = rss - ping;
        eprintln!(
            "master {bits}: max RSS {:.1} MB, {:.1} MB over ping",
            rss as f64 / 1e6,
            own as f64 / 1e6
        );
        assert!(
            own < MASTER_BOUND,
            "master: max RSS {rss} bytes, {own} over the ping baseline {ping}, bound {MASTER_BOUND}"
        );
    }
    for (cmd, extra) in [
        ("normalize", &[][..]),
        ("reverb", &["--room-size", "1", "--wet-level", "0.5"][..]),
        ("pitch-shift", &["--semitones", "-7"][..]),
        ("pitch-shift", &["--semitones", "12"][..]),
    ] {
        let mut args = vec![cmd, "--input", path, "--output", o];
        args.extend_from_slice(extra);
        let rss = max_rss_bytes(&args);
        let own = rss - ping;
        eprintln!(
            "{cmd}: max RSS {:.1} MB, {:.1} MB over ping",
            rss as f64 / 1e6,
            own as f64 / 1e6
        );
        assert!(
            own < PROCESS_BOUND,
            "{cmd}: max RSS {rss} bytes, {own} over the ping baseline {ping}, bound {PROCESS_BOUND}"
        );
    }
    let _ = std::fs::remove_file(&out);
    let _ = std::fs::remove_file(&p);
}

#[test]
fn vox_peak_rss_on_a_minute_long_line() {
    // A 0.4 s harmonic syllable, sung 120 times over 60 s.
    let rate = 44_100;
    let n = (0.4 * f64::from(rate)) as usize;
    let syl: Vec<f32> = (0..n)
        .map(|i| {
            let t = i as f64 / f64::from(rate);
            (1..20)
                .map(|k| (2.0 * std::f64::consts::PI * 140.0 * k as f64 * t).sin() / k as f64)
                .sum::<f64>() as f32
                * 0.2
        })
        .collect();
    let wav = write_i16("vox-mem-syl.wav", rate, &[syl]);
    let syllables: Vec<serde_json::Value> = (0..120)
        .map(|i| {
            serde_json::json!({"wav": wav.to_str().unwrap(), "midi": 55 + (i % 12),
                               "startSec": i as f64 * 0.5, "durSec": 0.45})
        })
        .collect();
    let spec = serde_json::json!({"specVersion": 3, "sampleRate": rate, "durationSec": 60.0,
                                  "syllables": syllables});
    let sp = scratch("vox-mem-spec.json");
    std::fs::write(&sp, serde_json::to_string(&spec).unwrap()).unwrap();
    let out = scratch("vox-mem-out.wav");
    let ping = max_rss_bytes(&["ping"]);
    let rss = max_rss_bytes(&[
        "vox",
        "--spec",
        sp.to_str().unwrap(),
        "--output",
        out.to_str().unwrap(),
    ]);
    let own = rss - ping;
    eprintln!(
        "vox 60 s: max RSS {:.1} MB, {:.1} MB over ping",
        rss as f64 / 1e6,
        own as f64 / 1e6
    );
    assert!(
        own < VOX_BOUND,
        "vox: max RSS {rss} bytes, {own} over the ping baseline {ping}, bound {VOX_BOUND}"
    );
    for p in [&wav, &sp, &out] {
        let _ = std::fs::remove_file(p);
    }
}
