//! Measurement tests on synthesized fixtures. Expected values come from the published standards
//! (BS.1770-4, EBU Tech 3341 / 3342) and from the construction of each fixture, never from the
//! previous tool.

mod common;
use common::*;

fn num(v: &serde_json::Value, k: &str) -> f64 {
    v[k].as_f64()
        .unwrap_or_else(|| panic!("{k} is not a number: {v}"))
}

fn near(got: f64, want: f64, tol: f64, what: &str) {
    assert!(
        (got - want).abs() <= tol,
        "{what}: got {got}, want {want} +-{tol}"
    );
}

// ---------------------------------------------------------------- loudness

/// EBU Tech 3341 case 1 / 2: stereo 1 kHz sine at -23 / -33 dBFS (each channel) reads -23.0 /
/// -33.0 LUFS +-0.1. Tech 3341 case 3-style constant tone: LRA 0.
#[test]
fn tech3341_stereo_sines() {
    for level in [-23.0, -33.0] {
        let s = sine(48_000, 1000.0, level, 20.0, 0.0);
        let p = write_f32("st.wav", 48_000, &[s.clone(), s]);
        let (_, v) = ok_json("loudness", &p);
        near(num(&v, "lufs"), level, 0.1, "lufs");
        near(num(&v, "peak_db"), level, 0.05, "peak_db");
        near(num(&v, "true_peak_dbtp"), level, 0.1, "true_peak_dbtp");
        near(num(&v, "lra"), 0.0, 0.1, "lra");
        near(num(&v, "plr_db"), 0.0, 0.2, "plr_db");
    }
}

/// BS.1770 single channel: a mono 997 Hz sine at -20 dBFS has mean square 0.005, so it reads
/// -20 - 3.01 = -23.0 LUFS (the K-weighting gain at 997 Hz cancels the -0.691 offset). At
/// 44.1 kHz, 16-bit, to exercise the any-rate filter design and the integer decode.
#[test]
fn mono_997hz_minus20_reads_minus23_at_44k1() {
    let p = write_i16("mono.wav", 44_100, &[sine(44_100, 997.0, -20.0, 10.0, 0.0)]);
    let (_, v) = ok_json("loudness", &p);
    near(num(&v, "lufs"), -23.0, 0.1, "lufs");
    near(num(&v, "peak_db"), -20.0, 0.05, "peak_db");
    near(num(&v, "peak_linear"), 0.1, 0.001, "peak_linear");
}

/// EBU Tech 3342 case 1: 20 s at -20 dBFS then 20 s at -30 dBFS (stereo 1 kHz): LRA 10 +-1.
#[test]
fn tech3342_lra_ten() {
    let mut s = sine(48_000, 1000.0, -20.0, 20.0, 0.0);
    s.extend(sine(48_000, 1000.0, -30.0, 20.0, 0.0));
    let p = write_f32("lra.wav", 48_000, &[s.clone(), s]);
    let (_, v) = ok_json("loudness", &p);
    near(num(&v, "lra"), 10.0, 1.0, "lra");
}

/// Tech 3341 true-peak style case: a 12 kHz sine at 48 kHz with a 45 degree phase has its
/// samples at 0.707 of its peak; the true peak is the sine's peak (-6.02 dBTP for amplitude
/// 0.5), within the Tech 3341 tolerance (+0.2 / -0.4 dB), and 3 dB above the sample peak.
#[test]
fn true_peak_finds_the_inter_sample_peak() {
    let s = sine(48_000, 12_000.0, -6.0206, 2.0, std::f64::consts::FRAC_PI_4);
    let p = write_f32("tp.wav", 48_000, &[s]);
    let (_, v) = ok_json("loudness", &p);
    let tp = num(&v, "true_peak_dbtp");
    assert!(
        (-6.42..=-5.82).contains(&tp),
        "true peak {tp} outside -6.02 +0.2/-0.4"
    );
    near(num(&v, "peak_db"), -9.03, 0.05, "sample peak");
}

/// Silence: every dB field is null, linear peaks 0. The app maps null to -inf / null, never 0.
#[test]
fn silence_gives_null() {
    let p = write_f32(
        "silence.wav",
        48_000,
        &[vec![0.0; 240_000], vec![0.0; 240_000]],
    );
    let (_, v) = ok_json("loudness", &p);
    for k in ["lufs", "peak_db", "true_peak_dbtp", "lra", "plr_db"] {
        assert!(v[k].is_null(), "{k} should be null: {v}");
    }
    assert_eq!(num(&v, "peak_linear"), 0.0);
    assert_eq!(num(&v, "true_peak_linear"), 0.0);
}

/// Below the -70 LUFS absolute gate: integrated loudness and LRA are null, the peaks are not.
#[test]
fn below_absolute_gate_is_null() {
    let p = write_f32(
        "quiet.wav",
        48_000,
        &[sine(48_000, 1000.0, -75.0, 5.0, 0.0)],
    );
    let (_, v) = ok_json("loudness", &p);
    assert!(v["lufs"].is_null(), "{v}");
    assert!(v["lra"].is_null(), "{v}");
    near(num(&v, "peak_db"), -75.0, 0.05, "peak_db");
}

/// LRA is null under 3 s (the app documents this), integrated loudness is still measured.
#[test]
fn lra_null_under_three_seconds() {
    let p = write_f32(
        "short.wav",
        48_000,
        &[sine(48_000, 1000.0, -20.0, 2.5, 0.0)],
    );
    let (_, v) = ok_json("loudness", &p);
    assert!(v["lra"].is_null(), "{v}");
    near(num(&v, "lufs"), -23.0, 0.1, "lufs");
}

/// The relative gate: 10 s of tone with 10 s at -50 dB below it. Ungated, the mean would be
/// ~3 dB lower; the -10 LU relative gate drops the quiet half.
#[test]
fn relative_gate_drops_quiet_passages() {
    let mut s = sine(48_000, 1000.0, -20.0, 10.0, 0.0);
    s.extend(sine(48_000, 1000.0, -60.0, 10.0, 0.0));
    let p = write_f32("gate.wav", 48_000, &[s]);
    let (_, v) = ok_json("loudness", &p);
    near(num(&v, "lufs"), -23.0, 0.15, "lufs");
}

// ---------------------------------------------------------------- analyze

#[test]
fn analyze_click_tracks_mono_and_stereo() {
    for (rate, bpm, stereo) in [
        (44_100u32, 120.0, false),
        (48_000, 128.0, true),
        (44_100, 128.0, true),
        (48_000, 120.0, false),
    ] {
        let c = clicks(rate, bpm, 16.0);
        let chans = if stereo { vec![c.clone(), c] } else { vec![c] };
        let p = write_f32("clicks.wav", rate, &chans);
        let (_, v) = ok_json("analyze", &p);
        near(num(&v, "bpm"), bpm, 0.5, &format!("bpm at {rate} Hz"));
        near(num(&v, "duration_seconds"), 16.0, 1e-6, "duration");
        assert_eq!(v["sample_rate"].as_u64().unwrap(), u64::from(rate));
        assert_eq!(v["channels"].as_u64().unwrap(), if stereo { 2 } else { 1 });
    }
}

#[test]
fn analyze_silence_and_short_files_give_zero_bpm() {
    let p = write_i16("silence.wav", 44_100, &[vec![0.0; 44_100 * 4]]);
    let (_, v) = ok_json("analyze", &p);
    assert_eq!(num(&v, "bpm"), 0.0);
    let p = write_f32("short.wav", 48_000, &[clicks(48_000, 120.0, 1.5)]);
    let (_, v) = ok_json("analyze", &p);
    assert_eq!(num(&v, "bpm"), 0.0);
    near(num(&v, "duration_seconds"), 1.5, 1e-6, "duration");
}

// ---------------------------------------------------------------- detect-key

/// C major: I-IV-V-I with the root doubled an octave below.
#[test]
fn detect_key_c_major() {
    let seq: [&[i32]; 4] = [
        &[48, 60, 64, 67],
        &[53, 60, 65, 69],
        &[55, 62, 67, 71],
        &[48, 60, 64, 67],
    ];
    let p = write_f32("cmaj.wav", 44_100, &[chords(44_100, &seq, 1.0, 3)]);
    let (_, v) = ok_json("detect-key", &p);
    assert_eq!(v["key_label"], "C major", "{v}");
    assert!(num(&v, "confidence") > 0.6, "{v}");
}

/// A minor: i-iv-V-i (Am, Dm, E, Am), stereo at 48 kHz.
#[test]
fn detect_key_a_minor() {
    let seq: [&[i32]; 4] = [
        &[45, 57, 60, 64],
        &[50, 57, 62, 65],
        &[52, 56, 59, 64],
        &[45, 57, 60, 64],
    ];
    let s = chords(48_000, &seq, 1.0, 3);
    let p = write_f32("amin.wav", 48_000, &[s.clone(), s]);
    let (_, v) = ok_json("detect-key", &p);
    assert_eq!(v["key"], "A", "{v}");
    assert_eq!(v["mode"], "minor", "{v}");
    assert_eq!(v["key_label"], "A minor");
    assert!(num(&v, "confidence") > 0.6, "{v}");
}

#[test]
fn detect_key_silence_is_low_confidence() {
    let p = write_f32("silence.wav", 44_100, &[vec![0.0; 44_100 * 2]]);
    let (_, v) = ok_json("detect-key", &p);
    assert_eq!(num(&v, "confidence"), 0.0);
    assert_eq!(v["key_label"], "C major");
}

/// Tech 3342 relative gate: 20 s at -20 dBFS then 20 s at -60 dBFS. The quiet half is more than
/// 20 LU below the mean, so it is gated out and LRA stays small; ungated it would be ~40 LU.
#[test]
fn lra_relative_gate_drops_the_quiet_half() {
    let mut s = sine(48_000, 1000.0, -20.0, 20.0, 0.0);
    s.extend(sine(48_000, 1000.0, -60.0, 20.0, 0.0));
    let p = write_f32("lra-gate.wav", 48_000, &[s]);
    let (_, v) = ok_json("loudness", &p);
    let lra = num(&v, "lra");
    assert!(lra < 5.0, "lra {lra}");
}

/// A WAV whose format chunk declares zero channels is refused, not a crash.
#[test]
fn zero_channel_wav_is_refused() {
    let mut b = Vec::new();
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&(36u32 + 4).to_le_bytes());
    b.extend_from_slice(b"WAVEfmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes()); // PCM
    b.extend_from_slice(&0u16.to_le_bytes()); // channels
    b.extend_from_slice(&44_100u32.to_le_bytes());
    b.extend_from_slice(&0u32.to_le_bytes());
    b.extend_from_slice(&0u16.to_le_bytes());
    b.extend_from_slice(&16u16.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&4u32.to_le_bytes());
    b.extend_from_slice(&[0, 0, 0, 0]);
    let p = scratch("zero-ch.wav");
    std::fs::write(&p, b).unwrap();
    let e = err_json(&["analyze", "--input", p.to_str().unwrap()]);
    assert_eq!(e["code"], "AUDIO_FILE_ERROR");
}
