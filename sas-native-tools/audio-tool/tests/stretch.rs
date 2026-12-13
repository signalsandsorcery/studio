//! `time-stretch` (census §3.12): the JSON the app reads, output length, and measured behaviour:
//! pitch kept (spectral peak), level kept, spectral purity on a tone, transients at scaled times,
//! stereo phase coherence, and the refusals.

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

/// Run time-stretch on `input`; the reply line, its JSON and the output WAV.
fn stretch(
    input: &Path,
    src: &str,
    tgt: &str,
) -> (String, serde_json::Value, hound::WavSpec, Vec<f32>) {
    let o = scratch("stretch-out.wav");
    let r = run(&[
        "time-stretch",
        "--input",
        s(input),
        "--output",
        s(&o),
        "--source-bpm",
        src,
        "--target-bpm",
        tgt,
    ]);
    assert_eq!(r.code, 0, "time-stretch failed: {}", r.stderr);
    assert!(r.stderr.is_empty(), "stderr: {}", r.stderr);
    assert_eq!(r.stdout.trim().lines().count(), 1);
    let line = r.stdout.trim().lines().last().unwrap().to_string();
    let v = serde_json::from_str(&line).unwrap();
    let (spec, d) = read_wav(&o);
    let _ = std::fs::remove_file(&o);
    (line, v, spec, d)
}

/// Magnitude of `x` at `hz` (Hann-windowed DFT bin at an arbitrary frequency).
fn mag_at(x: &[f32], rate: u32, hz: f64) -> f64 {
    let n = x.len() as f64;
    let (mut re, mut im) = (0.0, 0.0);
    for (i, v) in x.iter().enumerate() {
        let w = 0.5 - 0.5 * (2.0 * PI * i as f64 / n).cos();
        let ph = 2.0 * PI * hz * i as f64 / f64::from(rate);
        re += w * f64::from(*v) * ph.cos();
        im -= w * f64::from(*v) * ph.sin();
    }
    (re * re + im * im).sqrt()
}

/// The strongest frequency in `lo..hi` (0.1 Hz steps after a 2 Hz coarse scan).
fn peak_hz(x: &[f32], rate: u32, lo: f64, hi: f64) -> f64 {
    let scan = |a: f64, b: f64, step: f64| {
        let mut best = (a, 0.0);
        let mut f = a;
        while f <= b {
            let m = mag_at(x, rate, f);
            if m > best.1 {
                best = (f, m);
            }
            f += step;
        }
        best.0
    };
    let c = scan(lo, hi, 2.0);
    scan(c - 2.0, c + 2.0, 0.1)
}

fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|v| f64::from(*v).powi(2)).sum::<f64>() / x.len() as f64).sqrt()
}

/// Channel `c` of interleaved `d`.
fn chan(d: &[f32], channels: usize, c: usize) -> Vec<f32> {
    d.iter().skip(c).step_by(channels).copied().collect()
}

#[test]
fn contract_and_length() {
    let rate = 44_100;
    let x = sine(rate, 440.0, -12.0, 2.0, 0.0);
    let p = write_f32("ts-contract.wav", rate, &[x.clone(), x]);
    let (line, v, spec, d) = stretch(&p, "120", "150");
    assert_keys_in_order(
        &line,
        &v,
        &[
            "type",
            "success",
            "output",
            "source_bpm",
            "target_bpm",
            "rate",
            "duration_seconds",
        ],
    );
    assert_eq!(v["type"], "time-stretch");
    assert_eq!(v["success"], true);
    assert!(v["output"].as_str().unwrap().ends_with("stretch-out.wav"));
    assert_eq!(v["source_bpm"], 120.0);
    assert_eq!(v["target_bpm"], 150.0);
    assert_eq!(v["rate"], 1.25);
    // Output: float32 at the input's rate and channel count, round(frames / rate) long.
    assert_eq!(spec.sample_format, hound::SampleFormat::Float);
    assert_eq!(spec.bits_per_sample, 32);
    assert_eq!(spec.sample_rate, rate);
    assert_eq!(spec.channels, 2);
    let frames = d.len() / 2;
    assert_eq!(frames, (88_200.0f64 / 1.25).round() as usize);
    let dur = v["duration_seconds"].as_f64().unwrap();
    assert!((dur - frames as f64 / 44_100.0).abs() < 1e-6, "{dur}");
    // The app's own bars formula on that duration: 1.6 s at 150 BPM is one bar.
    assert!((dur * 150.0 / 240.0 - 1.0).abs() < 1e-3);
}

#[test]
fn slower_lengthens_and_sixteen_bit_input_is_read() {
    let rate = 48_000;
    let x = sine(rate, 220.0, -6.0, 1.5, 0.0);
    let p = write_i16("ts-i16.wav", rate, &[x]);
    let (_, v, spec, d) = stretch(&p, "128", "96");
    assert_eq!(spec.channels, 1);
    assert_eq!(d.len(), (72_000.0f64 * 128.0 / 96.0).round() as usize);
    assert_eq!(v["rate"], 0.75);
    assert!((v["duration_seconds"].as_f64().unwrap() - 2.0).abs() < 1e-4);
}

#[test]
fn pitch_level_and_purity_are_kept() {
    let rate = 44_100;
    for (src, tgt) in [("100", "125"), ("125", "100"), ("90", "171")] {
        let x = sine(rate, 440.0, -12.0, 3.0, 0.0);
        let p = write_f32("ts-pitch.wav", rate, std::slice::from_ref(&x));
        let (_, _, _, y) = stretch(&p, src, tgt);
        // Away from the edges.
        let mid = &y[y.len() / 4..y.len() * 3 / 4];
        let f = peak_hz(mid, rate, 300.0, 900.0);
        assert!((f - 440.0).abs() < 1.0, "{src}->{tgt}: peak at {f} Hz");
        let db = 20.0 * (rms(mid) / rms(&x)).log10();
        assert!(db.abs() < 0.5, "{src}->{tgt}: level changed by {db} dB");
        // A good alignment keeps the tone pure: in every 100 ms block (exactly 44 cycles), the
        // residual after removing the block's fitted 440 Hz sinusoid is under -40 dB of the
        // tone. (Blocks, not the whole span: integer-sample alignment lets the phase wander
        // slowly, which is inaudible and not distortion.)
        let mut purity = f64::NEG_INFINITY;
        for blk in mid.as_chunks::<4410>().0 {
            let (mut c, mut sn) = (0.0, 0.0);
            for (i, v) in blk.iter().enumerate() {
                let ph = 2.0 * PI * 440.0 * i as f64 / f64::from(rate);
                c += f64::from(*v) * ph.cos();
                sn += f64::from(*v) * ph.sin();
            }
            let (c, sn) = (2.0 * c / blk.len() as f64, 2.0 * sn / blk.len() as f64);
            let resid: Vec<f32> = blk
                .iter()
                .enumerate()
                .map(|(i, v)| {
                    let ph = 2.0 * PI * 440.0 * i as f64 / f64::from(rate);
                    (f64::from(*v) - c * ph.cos() - sn * ph.sin()) as f32
                })
                .collect();
            purity = purity.max(20.0 * (rms(&resid) / rms(blk)).log10());
        }
        assert!(purity < -40.0, "{src}->{tgt}: residual {purity} dB");
    }
}

#[test]
fn transients_land_at_scaled_times_once_each() {
    let rate = 44_100;
    // 120 BPM clicks over 4 s stretched to 100 BPM: beats every 0.6 s.
    let p = write_f32("ts-clicks.wav", rate, &[clicks(rate, 120.0, 4.0)]);
    let (_, _, _, y) = stretch(&p, "120", "100");
    let block = (0.01 * f64::from(rate)) as usize;
    let env: Vec<f32> = y
        .chunks(block)
        .map(|c| c.iter().fold(0.0f32, |m, v| m.max(v.abs())))
        .collect();
    let peak = env.iter().fold(0.0f32, |m, v| m.max(*v));
    // Local maxima over half the peak, more than 50 ms apart.
    let mut hits: Vec<f64> = Vec::new();
    for i in 0..env.len() {
        let l = if i > 0 { env[i - 1] } else { 0.0 };
        let r = env.get(i + 1).copied().unwrap_or(0.0);
        if env[i] > 0.5 * peak && env[i] >= l && env[i] > r {
            let t = i as f64 * 0.01;
            if hits.last().is_none_or(|h| t - h > 0.05) {
                hits.push(t);
            }
        }
    }
    assert_eq!(hits.len(), 8, "one transient per beat: {hits:?}");
    for (k, t) in hits.iter().enumerate() {
        let want = 0.6 * k as f64;
        assert!((t - want).abs() < 0.025, "beat {k}: {t} s, want {want} s");
    }
}

#[test]
fn stereo_stays_phase_coherent() {
    let rate = 44_100;
    // Broadband left (deterministic noise plus partials), right = left delayed 7 samples.
    let n = 2 * rate as usize;
    let mut seed = 12345u32;
    let l: Vec<f32> = (0..n)
        .map(|i| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let noise = (seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5;
            let t = i as f64 / f64::from(rate);
            0.2 * noise
                + (0.2 * (2.0 * PI * 330.0 * t).sin() + 0.1 * (2.0 * PI * 1234.5 * t).sin()) as f32
        })
        .collect();
    let d = 7;
    let r: Vec<f32> = (0..n)
        .map(|i| if i >= d { l[i - d] } else { 0.0 })
        .collect();
    let neg: Vec<f32> = l.iter().map(|v| -v).collect();
    let p = write_f32("ts-stereo.wav", rate, &[l.clone(), r, neg]);
    let (_, _, spec, y) = stretch(&p, "120", "140");
    assert_eq!(spec.channels, 3);
    let (yl, yr, yn) = (chan(&y, 3, 0), chan(&y, 3, 1), chan(&y, 3, 2));
    // A polarity-inverted channel stays exactly inverted.
    assert!(yl.iter().zip(&yn).all(|(a, b)| *a == -*b));
    // The inter-channel delay survives: cross-correlation peaks at lag 7.
    let mid = yl.len() / 4..yl.len() * 3 / 4;
    let best = (-20i64..=20)
        .max_by(|a, b| {
            let c = |lag: i64| -> f64 {
                mid.clone()
                    .map(|i| f64::from(yl[i]) * f64::from(yr[(i as i64 + lag) as usize]))
                    .sum()
            };
            c(*a).total_cmp(&c(*b))
        })
        .unwrap();
    assert_eq!(best, d as i64);
}

fn some_wav() -> std::path::PathBuf {
    write_f32("ts-in.wav", 44_100, &[sine(44_100, 440.0, -12.0, 0.5, 0.0)])
}

#[test]
fn refusals() {
    let p = some_wav();
    let o = scratch("ts-never.wav");
    let base = |src: &str, tgt: &str| -> Vec<String> {
        [
            "time-stretch",
            "--input",
            s(&p),
            "--output",
            s(&o),
            "--source-bpm",
            src,
            "--target-bpm",
            tgt,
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
    // Rate outside [0.25, 4].
    assert_eq!(code(&base("60", "300")), "INVALID_ARGUMENT");
    assert_eq!(code(&base("200", "40")), "INVALID_ARGUMENT");
    // Bad numbers.
    assert_eq!(code(&base("abc", "120")), "INVALID_ARGUMENT");
    assert_eq!(code(&base("0", "120")), "INVALID_ARGUMENT");
    assert_eq!(code(&base("120", "-5")), "INVALID_ARGUMENT");
    // Unknown and missing flags.
    let mut a = base("120", "130");
    a.extend(["--rate".to_string(), "1.1".to_string()]);
    assert_eq!(code(&a), "UNKNOWN_FLAG");
    let a = base("120", "130");
    assert_eq!(code(&a[..7]), "MISSING_ARGUMENT");
    // Missing input file: AUDIO_FILE_ERROR and no output left behind.
    let mut a = base("120", "130");
    a[2] = s(&scratch("missing.wav")).to_string();
    assert_eq!(code(&a), "AUDIO_FILE_ERROR");
    assert!(!o.exists());
    // Output over the input is refused, and the input is untouched.
    let before = std::fs::read(&p).unwrap();
    let mut a = base("120", "130");
    a[4] = s(&p).to_string();
    assert_eq!(code(&a), "INVALID_ARGUMENT");
    assert_eq!(std::fs::read(&p).unwrap(), before);
}

#[test]
fn corrupt_input_leaves_no_output() {
    // A WAV header that promises more data than the file holds, cut mid-sample.
    let p = write_f32(
        "ts-cut.wav",
        44_100,
        &[sine(44_100, 440.0, -12.0, 1.0, 0.0)],
    );
    let mut bytes = std::fs::read(&p).unwrap();
    bytes.truncate(bytes.len() - 2);
    std::fs::write(&p, bytes).unwrap();
    let o = scratch("ts-cut-out.wav");
    let v = err_json(&[
        "time-stretch",
        "--input",
        s(&p),
        "--output",
        s(&o),
        "--source-bpm",
        "100",
        "--target-bpm",
        "110",
    ]);
    assert_eq!(v["code"], "AUDIO_FILE_ERROR");
    assert!(!o.exists(), "partial output removed");
}
