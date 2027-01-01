//! `onset`: detection accuracy on click trains, silence, the reply contract (sas-app
//! `audio-feature-service.ts` `extractOnsets` and its tests' mocks) and the dropped flags.

mod common;
use common::*;

/// Irregular onset times (s): spacings from 150 ms to 800 ms, none in the first or last 80 ms.
const TIMES: [f64; 10] = [0.30, 0.75, 0.90, 1.70, 2.05, 2.60, 3.00, 3.15, 3.90, 4.50];

/// Largest distance (s) allowed between a reported onset and the true attack (the first sample
/// of the click). The app reads the times as they are (`onset-audio.ts`, no offset), so this is
/// the error the app sees. One 1024-sample shift is 21-23 ms at 44.1/48 kHz: far outside it.
const TOLERANCE_S: f64 = 0.010;

/// The reported onset times (s), as the app reads them: no offset.
fn reported(v: &serde_json::Value) -> Vec<f64> {
    v["onsets"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t.as_f64().unwrap())
        .collect()
}

#[test]
fn click_train_onsets_within_10_ms_mono_and_stereo() {
    for (rate, nch) in [(44_100u32, 1usize), (48_000, 2), (96_000, 1)] {
        let c = clicks_at(rate, &TIMES, 5.0);
        let p = write_f32("clicks.wav", rate, &vec![c; nch]);
        let (_, v) = ok_json("onset", &p);
        let got = reported(&v);
        assert_eq!(got.len(), TIMES.len(), "{rate} Hz count: {got:?}");
        assert_eq!(v["count"].as_u64().unwrap() as usize, TIMES.len());
        for (g, want) in got.iter().zip(TIMES) {
            assert!(
                (g - want).abs() <= TOLERANCE_S,
                "{rate} Hz: reported {g} vs true attack {want}"
            );
        }
        let s = v["strengths"].as_array().unwrap();
        assert_eq!(s.len(), TIMES.len());
        assert!(s.iter().all(|x| x.as_f64().unwrap().is_finite()));
    }
}

#[test]
fn early_click_is_reported_at_its_attack() {
    // An attack in the file's first 2048 samples, the earliest the detector sees: a tool that
    // shifted times back by 1024 samples would report it near (or clamped at) 0.
    for rate in [44_100u32, 48_000] {
        let at = 0.035;
        let c = clicks_at(rate, &[at, 1.0], 2.0);
        let p = write_f32("early.wav", rate, &[c]);
        let (_, v) = ok_json("onset", &p);
        let got = reported(&v);
        assert_eq!(got.len(), 2, "{rate} Hz: {got:?}");
        assert!(
            (got[0] - at).abs() <= TOLERANCE_S,
            "{rate} Hz: reported {} vs true attack {at}",
            got[0]
        );
    }
}

#[test]
fn a_loop_cut_off_while_it_sounds_has_no_onset_at_its_end() {
    // A tone that is still there at the last sample, as in a loop cut from a longer piece. Lengths that end the
    // detector's last window at different places.
    for frames in [96_000usize, 96_100, 97_003, 100_000] {
        let mut s = clicks_at(48_000, &[0.5, 1.0, 1.5], frames as f64 / 48_000.0);
        let tone = sine(48_000, 220.0, -12.0, frames as f64 / 48_000.0, 0.0);
        for (i, (s, t)) in s.iter_mut().zip(tone).enumerate() {
            *s = 0.5 * *s + t * (i as f32 / 4_800.0).min(1.0);
        }
        let p = write_f32("cut.wav", 48_000, &[s]);
        let (_, v) = ok_json("onset", &p);
        let late: Vec<f64> = reported(&v).into_iter().filter(|t| *t > 1.6).collect();
        assert!(late.is_empty(), "{frames} frames: {late:?}");
    }
}

#[test]
fn silence_has_no_onsets() {
    let p = write_f32("silence.wav", 48_000, &vec![vec![0.0; 48_000 * 2]; 2]);
    let (_, v) = ok_json("onset", &p);
    assert_eq!(v["onsets"].as_array().unwrap().len(), 0);
    assert_eq!(v["strengths"].as_array().unwrap().len(), 0);
    assert_eq!(v["count"], 0);
    assert_eq!(v["channels"], 2);
}

#[test]
fn steady_tone_has_no_onsets_after_its_start() {
    // A sine with a 10 ms fade-in only: at most its start, never a stream of false hits.
    let rate = 48_000;
    let mut s = sine(rate, 440.0, -12.0, 4.0, 0.0);
    for (i, v) in s.iter_mut().take(480).enumerate() {
        *v *= i as f32 / 480.0;
    }
    let p = write_f32("tone.wav", rate, &[s]);
    let (_, v) = ok_json("onset", &p);
    assert!(v["count"].as_u64().unwrap() <= 1, "{v}");
}

#[test]
fn onset_contract() {
    let p = write_f32("clicks.wav", 44_100, &[clicks_at(44_100, &TIMES, 5.0)]);
    let (line, v) = ok_json("onset", &p);
    assert_keys_in_order(
        &line,
        &v,
        &[
            "type",
            "success",
            "onsets",
            "strengths",
            "count",
            "duration_seconds",
            "sample_rate",
            "channels",
            "threshold",
            "min_interval_ms",
        ],
    );
    assert_eq!(v["type"], "onset");
    assert_eq!(v["success"], true);
    assert!(v["onsets"]
        .as_array()
        .unwrap()
        .iter()
        .all(|x| x.is_number()));
    assert!(v["strengths"]
        .as_array()
        .unwrap()
        .iter()
        .all(|x| x.is_number()));
    for k in ["count", "sample_rate", "channels"] {
        assert!(v[k].is_u64(), "{k}");
    }
    for k in ["duration_seconds", "threshold", "min_interval_ms"] {
        assert!(v[k].is_number(), "{k}");
    }
    assert_eq!(v["sample_rate"], 44_100);
    assert_eq!(v["channels"], 1);
    assert_eq!(v["duration_seconds"].as_f64().unwrap(), 5.0);
    assert_eq!(v["threshold"].as_f64().unwrap(), 1.5);
    assert_eq!(v["min_interval_ms"].as_f64().unwrap(), 30.0);
}

#[test]
fn dropped_flags_are_refused() {
    let p = write_f32("clicks.wav", 44_100, &[clicks_at(44_100, &TIMES, 5.0)]);
    let path = p.to_str().unwrap();
    for flag in [["--threshold", "2.0"], ["--min-interval-ms", "50"]] {
        let e = err_json(&["onset", "--input", path, flag[0], flag[1]]);
        assert_eq!(e["code"], "UNKNOWN_FLAG", "{flag:?}");
        assert_eq!(e["type"], "error");
    }
    assert_eq!(err_json(&["onset"])["code"], "MISSING_ARGUMENT");
    assert_eq!(
        err_json(&["onset", "--input", "/nonexistent/x.wav"])["code"],
        "AUDIO_FILE_ERROR"
    );
}
