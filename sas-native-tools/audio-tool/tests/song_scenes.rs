//! `song-scenes`: the numbers of a loud scene with a deep bass and of a quiet one, and the refusals.

mod common;
use common::*;

const RATE: u32 = 48_000;

fn song() -> String {
    // Two bars each at 120 BPM: loud with a 50 Hz bass in its second bar, then quiet.
    let loud = |n: usize| {
        let bass = if n >= 96_000 { 0.5 } else { 0.0 };
        0.3 * tone(n, 2_000.0) + bass * tone(n, 50.0)
    };
    let wave: Vec<f32> = (0..192_000)
        .map(loud)
        .chain((0..192_000).map(|n| 0.01 * tone(n, 300.0)))
        .collect();
    write_f32("song.wav", RATE, &[wave.clone(), wave])
        .to_str()
        .unwrap()
        .to_string()
}

fn tone(n: usize, hz: f64) -> f32 {
    (n as f64 * hz * std::f64::consts::TAU / f64::from(RATE)).sin() as f32
}

fn run(scenes: &str) -> Result<serde_json::Value, serde_json::Value> {
    let input = song();
    let args = [
        "song-scenes",
        "--input",
        &input,
        "--bpm",
        "120",
        "--scenes",
        scenes,
    ]
    .map(String::from);
    sas_native_audio_tool::cli::run(&args)
        .map(|line| serde_json::from_str(&line).unwrap())
        .map_err(|e| serde_json::from_str(&e.to_json()).unwrap())
}

#[test]
fn a_loud_scene_has_more_energy_and_its_bass_is_where_it_sounds() {
    let reply = run("192000:7680,192000:7680").unwrap();
    let scenes = reply["scenes"].as_array().unwrap();
    assert_eq!(scenes.len(), 2);
    let axis = |at: usize, name: &str| scenes[at]["expression"][name].as_f64().unwrap();
    assert!(axis(0, "energy") > axis(1, "energy") + 0.3, "{reply}");
    assert!(axis(0, "warmth") < axis(1, "warmth"), "{reply}");
    assert_eq!(
        scenes[0]["occupancy"]["subBassWindows"],
        serde_json::json!([[3_840, 7_680]])
    );
    // Drums and a voice are not given, so none are claimed.
    assert_eq!(scenes[1]["occupancy"], serde_json::json!({}));
}

#[test]
fn scenes_that_do_not_fill_the_file_are_refused() {
    for (scenes, code) in [
        ("192000:7680", "AUDIO_FILE_ERROR"),
        ("192000:7680,192001:7680", "AUDIO_FILE_ERROR"),
        ("192000:7680,0:7680", "INVALID_ARGUMENT"),
        ("192000", "INVALID_ARGUMENT"),
    ] {
        assert_eq!(run(scenes).unwrap_err()["code"], code, "{scenes}");
    }
}
