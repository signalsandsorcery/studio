//! Test helpers: synthesized fixtures written as WAV files, and a runner for the binary.
#![allow(dead_code)]

use std::f64::consts::PI;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

static COUNTER: AtomicUsize = AtomicUsize::new(0);

/// A fresh path in a per-process scratch folder under the system temp dir.
pub fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("sas-native-tools-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    dir.join(format!("{n}-{name}"))
}

/// Write `channels` (equal lengths) as 32-bit float WAV.
pub fn write_f32(name: &str, rate: u32, channels: &[Vec<f32>]) -> PathBuf {
    let path = scratch(name);
    let spec = hound::WavSpec {
        channels: channels.len() as u16,
        sample_rate: rate,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };
    let mut w = hound::WavWriter::create(&path, spec).unwrap();
    for i in 0..channels[0].len() {
        for ch in channels {
            w.write_sample(ch[i]).unwrap();
        }
    }
    w.finalize().unwrap();
    path
}

/// Write `channels` as 16-bit PCM WAV.
pub fn write_i16(name: &str, rate: u32, channels: &[Vec<f32>]) -> PathBuf {
    let path = scratch(name);
    let spec = hound::WavSpec {
        channels: channels.len() as u16,
        sample_rate: rate,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(&path, spec).unwrap();
    for i in 0..channels[0].len() {
        for ch in channels {
            let v = (f64::from(ch[i]) * 32767.0)
                .round()
                .clamp(-32768.0, 32767.0) as i16;
            w.write_sample(v).unwrap();
        }
    }
    w.finalize().unwrap();
    path
}

/// A sine with peak level `dbfs`, `secs` long.
pub fn sine(rate: u32, hz: f64, dbfs: f64, secs: f64, phase: f64) -> Vec<f32> {
    let amp = 10f64.powf(dbfs / 20.0);
    let n = (secs * f64::from(rate)).round() as usize;
    (0..n)
        .map(|i| (amp * (2.0 * PI * hz * i as f64 / f64::from(rate) + phase).sin()) as f32)
        .collect()
}

/// A click track: a 5 ms decaying 2 kHz burst on every beat.
pub fn clicks(rate: u32, bpm: f64, secs: f64) -> Vec<f32> {
    let n = (secs * f64::from(rate)).round() as usize;
    let mut out = vec![0.0f32; n];
    let burst = (0.005 * f64::from(rate)) as usize;
    let mut beat = 0usize;
    loop {
        let start = (beat as f64 * 60.0 / bpm * f64::from(rate)).round() as usize;
        if start >= n {
            break;
        }
        for j in 0..burst.min(n - start) {
            let t = j as f64 / f64::from(rate);
            let env = (-(j as f64) / (burst as f64 / 4.0)).exp();
            out[start + j] = (0.8 * env * (2.0 * PI * 2000.0 * t).sin()) as f32;
        }
        beat += 1;
    }
    out
}

fn midi_hz(m: i32) -> f64 {
    440.0 * 2f64.powf(f64::from(m - 69) / 12.0)
}

/// A sequence of chords (MIDI note lists), each `secs` long, notes as sines with two harmonics.
pub fn chords(rate: u32, seq: &[&[i32]], secs: f64, repeats: usize) -> Vec<f32> {
    let per = (secs * f64::from(rate)).round() as usize;
    let mut out = Vec::with_capacity(per * seq.len() * repeats);
    for _ in 0..repeats {
        for chord in seq {
            for i in 0..per {
                let t = i as f64 / f64::from(rate);
                let fade = (i.min(per - i) as f64 / (0.01 * f64::from(rate))).min(1.0);
                let mut v = 0.0;
                for &m in *chord {
                    let f = midi_hz(m);
                    v += (2.0 * PI * f * t).sin() + 0.3 * (2.0 * PI * 2.0 * f * t).sin();
                }
                out.push((0.15 * fade * v) as f32);
            }
        }
    }
    out
}

/// Result of one run of the binary.
pub struct Run {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

pub fn run(args: &[&str]) -> Run {
    let out = Command::new(env!("CARGO_BIN_EXE_sas-audio-tool"))
        .args(args)
        .output()
        .unwrap();
    Run {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8(out.stdout).unwrap(),
        stderr: String::from_utf8(out.stderr).unwrap(),
    }
}

/// Run `cmd --input <path>`, require success and parse the (single, last) stdout line.
pub fn ok_json(cmd: &str, path: &std::path::Path) -> (String, serde_json::Value) {
    let r = run(&[cmd, "--input", path.to_str().unwrap()]);
    assert_eq!(r.code, 0, "{cmd} failed: {}", r.stderr);
    assert!(r.stderr.is_empty(), "stderr not empty: {}", r.stderr);
    let line = r.stdout.trim().lines().last().unwrap().to_string();
    let v = serde_json::from_str(&line).unwrap();
    (line, v)
}

/// The error envelope from the last stderr line, after checking exit code 1 and an empty stdout.
pub fn err_json(args: &[&str]) -> serde_json::Value {
    let r = run(args);
    assert_eq!(r.code, 1, "expected failure, stdout: {}", r.stdout);
    assert!(r.stdout.is_empty(), "stdout not empty: {}", r.stdout);
    let last = r.stderr.trim().lines().last().unwrap();
    serde_json::from_str(last).unwrap()
}

/// Assert `line` has exactly `keys`, in this order (the raw JSON text, so order is checked).
pub fn assert_keys_in_order(line: &str, v: &serde_json::Value, keys: &[&str]) {
    let obj = v.as_object().unwrap();
    let mut got: Vec<&str> = obj.keys().map(String::as_str).collect();
    got.sort_unstable();
    let mut want = keys.to_vec();
    want.sort_unstable();
    assert_eq!(got, want, "field set");
    let positions: Vec<usize> = keys
        .iter()
        .map(|k| line.find(&format!("\"{k}\":")).unwrap())
        .collect();
    assert!(
        positions.windows(2).all(|w| w[0] < w[1]),
        "field order in {line}"
    );
}

/// A 5 ms decaying 2 kHz burst at each of `times` (seconds), `secs` long.
pub fn clicks_at(rate: u32, times: &[f64], secs: f64) -> Vec<f32> {
    let n = (secs * f64::from(rate)).round() as usize;
    let mut out = vec![0.0f32; n];
    let burst = (0.005 * f64::from(rate)) as usize;
    for &at in times {
        let start = (at * f64::from(rate)).round() as usize;
        for j in 0..burst.min(n.saturating_sub(start)) {
            let t = j as f64 / f64::from(rate);
            let env = (-(j as f64) / (burst as f64 / 4.0)).exp();
            out[start + j] = (0.8 * env * (2.0 * PI * 2000.0 * t).sin()) as f32;
        }
    }
    out
}
