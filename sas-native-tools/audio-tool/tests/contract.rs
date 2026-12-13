//! JSON contract per command: the exact field set, order and types the app reads
//! (sas-app `audio-feature-service.ts`, `audio-tool-installer.ts`, `sample-scan-tools.ts` and
//! their tests' mocks of the tool's output), and the error envelope.

mod common;
use common::*;

#[test]
fn cpu_contract() {
    let r = run(&["cpu"]);
    assert_eq!(r.code, 0);
    assert!(r.stderr.is_empty());
    let line = r.stdout.trim();
    let v: serde_json::Value = serde_json::from_str(line).unwrap();
    assert_keys_in_order(
        line,
        &v,
        &["type", "success", "arch", "x86_64_v3", "features"],
    );
    assert_eq!(v["type"], "cpu");
    assert_eq!(v["success"], true);
    assert_eq!(v["arch"], std::env::consts::ARCH);
    let f = v["features"].as_object().unwrap();
    let names = [
        "avx", "avx2", "bmi1", "bmi2", "f16c", "fma", "lzcnt", "movbe", "xsave",
    ];
    assert_eq!(
        f.keys().cloned().collect::<Vec<_>>(),
        names.map(String::from).to_vec()
    );
    // x86_64_v3 is exactly every feature present
    let all = names.iter().all(|n| f[*n].as_bool().unwrap());
    assert_eq!(v["x86_64_v3"].as_bool().unwrap(), all);
    // a flag is refused
    let r = run(&["cpu", "--x"]);
    assert_ne!(r.code, 0);
}

#[test]
fn ping_contract() {
    let r = run(&["ping"]);
    assert_eq!(r.code, 0);
    assert!(r.stderr.is_empty());
    // The app parses the WHOLE trimmed stdout as one object.
    let line = r.stdout.trim();
    let v: serde_json::Value = serde_json::from_str(line).unwrap();
    assert_keys_in_order(line, &v, &["type", "success", "status", "version"]);
    assert_eq!(v["type"], "ping");
    assert_eq!(v["success"], true);
    assert_eq!(v["status"], "ok");
    let ver = v["version"].as_str().unwrap();
    assert!(!ver.trim().is_empty());
    assert_eq!(ver, env!("CARGO_PKG_VERSION"));
}

#[test]
fn analyze_contract() {
    let p = write_f32("tone.wav", 44_100, &[sine(44_100, 440.0, -12.0, 3.0, 0.0)]);
    let (line, v) = ok_json("analyze", &p);
    assert_keys_in_order(
        &line,
        &v,
        &[
            "type",
            "success",
            "bpm",
            "duration_seconds",
            "sample_rate",
            "channels",
        ],
    );
    assert_eq!(v["type"], "analyze");
    assert!(v["success"].is_boolean());
    for k in ["bpm", "duration_seconds", "sample_rate", "channels"] {
        assert!(v[k].is_number(), "{k}");
    }
}

#[test]
fn detect_key_contract() {
    let p = write_f32("tone.wav", 44_100, &[sine(44_100, 440.0, -12.0, 3.0, 0.0)]);
    let (line, v) = ok_json("detect-key", &p);
    assert_keys_in_order(
        &line,
        &v,
        &["type", "success", "key", "mode", "key_label", "confidence"],
    );
    assert_eq!(v["type"], "detect-key");
    // The scan tool's inline caller accepts the reply only when success === true.
    assert_eq!(v["success"], true);
    let key = v["key"].as_str().unwrap();
    let mode = v["mode"].as_str().unwrap();
    assert!(mode == "major" || mode == "minor");
    assert_eq!(v["key_label"].as_str().unwrap(), format!("{key} {mode}"));
    let c = v["confidence"].as_f64().unwrap();
    assert!((-1.0..=1.0).contains(&c));
}

#[test]
fn loudness_contract() {
    let p = write_f32("tone.wav", 48_000, &[sine(48_000, 1000.0, -20.0, 4.0, 0.0)]);
    let (line, v) = ok_json("loudness", &p);
    let keys = [
        "type",
        "success",
        "lufs",
        "peak_db",
        "peak_linear",
        "true_peak_dbtp",
        "true_peak_linear",
        "lra",
        "plr_db",
    ];
    assert_keys_in_order(&line, &v, &keys);
    assert_eq!(v["type"], "loudness");
    assert_eq!(v["success"], true);
    for k in &keys[2..] {
        assert!(v[*k].is_number(), "{k} should be a number for a tone");
    }
}

#[test]
fn error_envelope_for_a_malformed_file() {
    let p = scratch("garbage.wav");
    std::fs::write(&p, b"RIFF\x10\x00\x00\x00WAVEnot really a wav file").unwrap();
    for cmd in ["analyze", "detect-key", "loudness"] {
        let e = err_json(&[cmd, "--input", p.to_str().unwrap()]);
        let obj = e.as_object().unwrap();
        let mut keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["code", "message", "severity", "type"]);
        assert_eq!(e["type"], "error");
        assert_eq!(e["code"], "AUDIO_FILE_ERROR");
        assert_eq!(e["severity"], "error");
        assert!(!e["message"].as_str().unwrap().is_empty());
    }
}

#[test]
fn non_wav_and_missing_inputs_are_refused() {
    let mp3 = scratch("song.mp3");
    std::fs::write(&mp3, [0xFFu8, 0xFB, 0x90, 0x64, 0, 0, 0, 0]).unwrap();
    let e = err_json(&["analyze", "--input", mp3.to_str().unwrap()]);
    assert_eq!(e["code"], "AUDIO_FILE_ERROR");
    let missing = scratch("absent.wav");
    let e = err_json(&["loudness", "--input", missing.to_str().unwrap()]);
    assert_eq!(e["code"], "AUDIO_FILE_ERROR");
    assert!(e["message"].as_str().unwrap().contains("not found"));
}

#[test]
fn argument_refusals() {
    assert_eq!(err_json(&["analyze"])["code"], "MISSING_ARGUMENT");
    assert_eq!(
        err_json(&["analyze", "--input"])["code"],
        "MISSING_ARGUMENT"
    );
    assert_eq!(err_json(&[])["code"], "MISSING_ARGUMENT");
    assert_eq!(
        err_json(&["analyze", "--input", "x.wav", "--threshold", "2"])["code"],
        "UNKNOWN_FLAG"
    );
    assert_eq!(err_json(&["ping", "--verbose"])["code"], "UNKNOWN_FLAG");
    assert_eq!(
        err_json(&["detect-key", "stray"])["code"],
        "INVALID_ARGUMENT"
    );
    assert_eq!(
        err_json(&["rhythm", "--input", "x.wav"])["code"],
        "UNKNOWN_COMMAND"
    );
}
