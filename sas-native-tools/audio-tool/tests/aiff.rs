//! AIFF / AIFF-C input (the decode set follows the callers: the app's sample import and scan
//! paths pass `.aif` / `.aiff` files). Each AIFF fixture is written by hand from the format's
//! published layout and must measure like the same signal written as WAV.

mod common;
use common::*;

use std::path::PathBuf;

/// The rate as an IEEE 754 80-bit extended float, big endian (integer rates only).
fn extended(rate: u32) -> [u8; 10] {
    let mut out = [0u8; 10];
    let lead = 31 - rate.leading_zeros(); // index of the top bit
    let exp = 16383 + lead as u16;
    out[..2].copy_from_slice(&exp.to_be_bytes());
    let mant = u64::from(rate) << (63 - lead);
    out[2..].copy_from_slice(&mant.to_be_bytes());
    out
}

/// Sample encodings of the fixture writer.
#[derive(Clone, Copy)]
enum Enc {
    /// Plain AIFF, big-endian integer of this many bits.
    Aiff(u16),
    /// AIFF-C `sowt`, little-endian 16-bit.
    Sowt,
    /// AIFF-C `fl32`.
    Fl32,
}

fn write_aiff(name: &str, rate: u32, channels: &[Vec<f32>], enc: Enc, comm_last: bool) -> PathBuf {
    let path = scratch(name);
    let n = channels[0].len();
    let nch = channels.len() as u16;
    let (aifc, bits, width) = match enc {
        Enc::Aiff(b) => (false, b, usize::from(b).div_ceil(8)),
        Enc::Sowt => (true, 16, 2),
        Enc::Fl32 => (true, 32, 4),
    };
    let mut data = Vec::with_capacity(n * channels.len() * width);
    for i in 0..n {
        for ch in channels {
            let x = f64::from(ch[i]);
            match enc {
                Enc::Fl32 => data.extend_from_slice(&(x as f32).to_be_bytes()),
                Enc::Sowt => {
                    let v = (x * 32767.0).round() as i16;
                    data.extend_from_slice(&v.to_le_bytes());
                }
                Enc::Aiff(b) => {
                    let full = f64::from(1u32 << (b - 1)) - 1.0;
                    // Left-justify in `width` bytes.
                    let v = ((x * full).round() as i32) << (32 - u32::from(b));
                    data.extend_from_slice(&v.to_be_bytes()[..width]);
                }
            }
        }
    }
    let mut comm = Vec::new();
    comm.extend_from_slice(&nch.to_be_bytes());
    comm.extend_from_slice(&(n as u32).to_be_bytes());
    comm.extend_from_slice(&bits.to_be_bytes());
    comm.extend_from_slice(&extended(rate));
    if aifc {
        comm.extend_from_slice(if matches!(enc, Enc::Fl32) {
            b"fl32"
        } else {
            b"sowt"
        });
        comm.extend_from_slice(&[0, 0]); // empty pascal name, padded
    }
    let chunk = |id: &[u8], body: &[u8]| {
        let mut c = id.to_vec();
        c.extend_from_slice(&(body.len() as u32).to_be_bytes());
        c.extend_from_slice(body);
        if body.len() % 2 == 1 {
            c.push(0);
        }
        c
    };
    let mut ssnd = vec![0u8; 8]; // offset 0, block size 0
    ssnd.extend_from_slice(&data);
    let (c, s) = (chunk(b"COMM", &comm), chunk(b"SSND", &ssnd));
    let mut body = if aifc {
        b"AIFC".to_vec()
    } else {
        b"AIFF".to_vec()
    };
    if aifc {
        body.extend_from_slice(&chunk(b"FVER", &0xA280_5140u32.to_be_bytes()));
    }
    // An unknown chunk the reader must skip, odd-sized to exercise the pad byte.
    body.extend_from_slice(&chunk(b"ANNO", b"odd"));
    if comm_last {
        body.extend_from_slice(&s);
        body.extend_from_slice(&c);
    } else {
        body.extend_from_slice(&c);
        body.extend_from_slice(&s);
    }
    let mut file = b"FORM".to_vec();
    file.extend_from_slice(&(body.len() as u32).to_be_bytes());
    file.extend_from_slice(&body);
    std::fs::write(&path, file).unwrap();
    path
}

fn num(v: &serde_json::Value, k: &str) -> f64 {
    v[k].as_f64().unwrap_or_else(|| panic!("{k}: {v}"))
}

#[test]
fn aiff_variants_measure_like_wav() {
    let rate = 44_100;
    let l = sine(rate, 997.0, -20.0, 6.0, 0.0);
    let r = sine(rate, 997.0, -26.0, 6.0, 0.3);
    let wav = write_f32("ref.wav", rate, &[l.clone(), r.clone()]);
    let (_, want) = ok_json("loudness", &wav);
    for (name, enc, comm_last) in [
        ("s16.aiff", Enc::Aiff(16), false),
        ("s24.aiff", Enc::Aiff(24), true),
        ("s12.aiff", Enc::Aiff(12), false),
        ("s8.aiff", Enc::Aiff(8), false),
        ("sowt.aifc", Enc::Sowt, false),
        ("fl32.aifc", Enc::Fl32, true),
    ] {
        let p = write_aiff(name, rate, &[l.clone(), r.clone()], enc, comm_last);
        let (_, got) = ok_json("loudness", &p);
        // 8 bits holds a -20 dBFS sine in about 13 steps: its peaks move by up to ~0.4 dB.
        let tol = if matches!(enc, Enc::Aiff(8)) {
            0.5
        } else {
            0.02
        };
        for k in ["lufs", "peak_db", "true_peak_dbtp"] {
            assert!(
                (num(&got, k) - num(&want, k)).abs() <= tol,
                "{name} {k}: {got} vs {want}"
            );
        }
        let (_, a) = ok_json("analyze", &p);
        assert_eq!(a["sample_rate"], rate, "{name}");
        assert_eq!(a["channels"], 2, "{name}");
        assert!(
            (num(&a, "duration_seconds") - 6.0).abs() < 1e-3,
            "{name}: {a}"
        );
    }
}

#[test]
fn aiff_48k_rate_and_mono_chop_output() {
    let p = write_aiff(
        "m48.aiff",
        48_000,
        &[sine(48_000, 440.0, -6.0, 1.0, 0.0)],
        Enc::Aiff(16),
        false,
    );
    let o = scratch("m48-out.wav");
    let r = run(&[
        "trim-range",
        "--input",
        p.to_str().unwrap(),
        "--output",
        o.to_str().unwrap(),
        "--bpm",
        "120",
        "--meter",
        "4",
        "--start-sample",
        "0",
        "--duration-samples",
        "24000",
    ]);
    assert_eq!(r.code, 0, "{}", r.stderr);
    let spec = hound::WavReader::open(&o).unwrap().spec();
    assert_eq!((spec.sample_rate, spec.channels), (48_000, 1));
}

#[test]
fn unsupported_aifc_compression_is_refused() {
    let p = write_aiff("ulaw.aifc", 8000, &[vec![0.0; 100]], Enc::Sowt, false);
    let mut b = std::fs::read(&p).unwrap();
    let at = b.windows(4).position(|w| w == b"sowt").unwrap();
    b[at..at + 4].copy_from_slice(b"ulaw");
    std::fs::write(&p, b).unwrap();
    let e = err_json(&["loudness", "--input", p.to_str().unwrap()]);
    assert_eq!(e["code"], "AUDIO_FILE_ERROR");
    assert!(e["message"].as_str().unwrap().contains("ulaw"), "{e}");
}

#[test]
fn other_containers_stay_refused() {
    let p = scratch("x.flac");
    std::fs::write(&p, b"fLaC\0\0\0\x22rest-of-a-fake-stream").unwrap();
    let e = err_json(&["analyze", "--input", p.to_str().unwrap()]);
    assert_eq!(e["code"], "AUDIO_FILE_ERROR");
}
