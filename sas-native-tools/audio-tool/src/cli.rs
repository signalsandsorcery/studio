//! Command-line contract, as the app's usage census records it (sas-app-mgmt #557).
//!
//! - `sas-audio-tool ping` -> stdout `{"type":"ping","success":true,"status":"ok","version":...}`.
//! - `sas-audio-tool cpu` -> stdout `{"type":"cpu","success":true,"arch","x86_64_v3","features":{...}}`: this
//!   machine's x86-64-v3 feature set, detected at run time. This tool is built for the baseline target (no AVX2), so
//!   it answers on any CPU; the app asks it before running a binary built for x86-64-v3 (the stem splitter).
//! - `sas-audio-tool analyze --input <path>` -> stdout
//!   `{"type":"analyze","success":true,"bpm","duration_seconds","sample_rate","channels"}`.
//! - `sas-audio-tool detect-key --input <path>` -> stdout
//!   `{"type":"detect-key","success":true,"key","mode","key_label","confidence"}`.
//! - `sas-audio-tool loudness --input <path>` -> stdout `{"type":"loudness","success":true,"lufs",
//!   "peak_db","peak_linear","true_peak_dbtp","true_peak_linear","lra","plr_db"}`, a non-finite
//!   value printed as `null`.
//! - `sas-audio-tool onset --input <path>` -> stdout `{"type":"onset","success":true,"onsets",
//!   "strengths","count","duration_seconds","sample_rate","channels","threshold",
//!   "min_interval_ms"}`. The old `--threshold` / `--min-interval-ms` flags are not accepted (no
//!   caller passes them): they get `UNKNOWN_FLAG`.
//!
//! - `sas-audio-tool song-scenes --input <path> --bpm <n> --scenes <frames>:<ticks>,...` -> stdout
//!   `{"type":"song-scenes","success":true,"scenes":[{"expression","occupancy"}]}`: what each scene of a song is like, as a
//!   Runepact 1.0 work says it. The file holds the scenes one after the other, 960 ticks to the quarter note. See
//!   [`crate::song_scenes`].
//!
//! - The chop family (`trim`, `trim-range`, `filter-sweep`, `tape-stop`, `echo`), see
//!   [`crate::chop`] for the DSP and `chop_cli` below for each command's flags and reply.
//!   `echo` alone reports failures as the whole stderr `{"error":{"message"}}`
//!   (census §3.11).
//! - `sas-audio-tool time-stretch --input --output --source-bpm --target-bpm` -> stdout
//!   `{"type":"time-stretch","success":true,"output","source_bpm","target_bpm","rate",
//!   "duration_seconds"}` (census §3.12); see [`crate::stretch`].
//! - `sas-audio-tool convert --input --output --sample-rate <n> [--bit-depth 32]
//!   [--quality best]` -> a float32 WAV at the new rate, duration kept, and stdout
//!   `{"type":"convert","success":true,"output","sample_rate","input_sample_rate","channels",
//!   "bit_depth","quality","duration_seconds"}` (census §3.14: the app reads only the exit
//!   code and, on failure, `code`). An unknown `--quality` is `INVALID_QUALITY`. See
//!   [`crate::resample`].
//! - `sas-audio-tool decode --input <flac> --output <wav>` -> the same samples as a 16 or 24-bit
//!   WAV at the file's own rate, and stdout `{"type":"decode","success":true,"output",
//!   "sample_rate","channels","bit_depth","frames","duration_seconds"}`. On failure `message` is a
//!   sentence for the person who chose the file, and the output is not touched. See
//!   [`crate::decode`].
//!
//! - `sas-audio-tool master --in --out [--target-lufs -14] [--ceiling-dbtp -1]
//!   [--bit-depth 24|16|32f] [--dither tpdf|none] [--seed 0]` -> the mastered WAV and one stdout
//!   line, the report `parseMasterReport` reads (census §3.13), see [`crate::master`]. A value
//!   that is not a number is `INVALID_NUMBER`; `--dither none` is refused for 16/24 bit and
//!   32f is never dithered.
//!
//! - `sas-audio-tool vox --spec <spec.json> --output <wav>` -> a mono float32 WAV of the sung line
//!   and stdout `{"type":"vox","success":true,"output","sample_rate","duration_seconds",
//!   "syllables","unvoiced_indices"}` (census §3.15), see [`crate::vox`]. Its failures are the
//!   usual envelope on STDOUT (the app reads stdout `message`), stderr stays empty.
//!
//! - The `process_audio` ops (census §3.16), each `--input --output` plus its own flags:
//!   `normalize`, `eq --freq 120|1000|8000 --gain-db`, `reverb [--room-size] [--wet-level]`,
//!   `pitch-shift --semitones`, `filter --type lowpass|highpass --cutoff-hz`, `gain --db`,
//!   `limit` -> a float32 WAV and stdout `{"type":<op>,"success":true,"output"}` (the app reads
//!   only the exit code). See [`crate::process`] for the DSP, ranges and defaults. `compress` is
//!   not a command of this tool (`UNKNOWN_COMMAND`): the app compresses with its bundled ffmpeg.
//!
//! Each success is one JSON line on stdout with exit code 0. Every failure is one JSON line
//! `{"type":"error","code","message","severity"}` on stderr with exit code 1; the app parses the
//! last stderr line and reads `message`, and feature-detects `UNKNOWN_COMMAND` / `UNKNOWN_FLAG`.

use std::path::Path;

use cantrips::analysis::Key;
use serde::Serialize;

use crate::{
    audio, chop, decode, key, loudness, master, onset, process, resample, song_scenes, stretch,
    tempo, vox, wavout,
};

/// A failure reported on stderr.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ToolError {
    #[serde(rename = "type")]
    kind: &'static str,
    pub code: &'static str,
    pub message: String,
    pub severity: &'static str,
    /// `echo` reports as `{"error":{"message"}}`, byte-for-byte the census shape (§3.11: the app parses the
    /// whole stderr and reads `error.message`).
    #[serde(skip)]
    pub nested: bool,
    /// `vox` reports failures on stdout (census §3.15: the app parses stdout and reads `message`).
    #[serde(skip)]
    pub on_stdout: bool,
}

#[derive(Serialize)]
struct NestedError<'a> {
    error: NestedInner<'a>,
}

#[derive(Serialize)]
struct NestedInner<'a> {
    message: &'a str,
}

impl ToolError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            kind: "error",
            code,
            message: message.into(),
            severity: "error",
            nested: false,
            on_stdout: false,
        }
    }

    fn into_stdout(mut self) -> Self {
        self.on_stdout = true;
        self
    }

    fn into_nested(mut self) -> Self {
        self.nested = true;
        self
    }

    /// The single stderr line.
    pub fn to_json(&self) -> String {
        if self.nested {
            return serde_json::to_string(&NestedError {
                error: NestedInner {
                    message: &self.message,
                },
            })
            .expect("error envelope serialises");
        }
        serde_json::to_string(self).expect("error envelope serialises")
    }
}

/// The x86-64-v3 level's features (AVX, AVX2, BMI1, BMI2, F16C, FMA, LZCNT, MOVBE, XSAVE), each detected at run
/// time. Off x86-64 every feature is false and `x86_64_v3` is false.
#[derive(Serialize)]
struct CpuFeatures {
    avx: bool,
    avx2: bool,
    bmi1: bool,
    bmi2: bool,
    f16c: bool,
    fma: bool,
    lzcnt: bool,
    movbe: bool,
    xsave: bool,
}

#[derive(Serialize)]
struct Cpu {
    #[serde(rename = "type")]
    kind: &'static str,
    success: bool,
    arch: &'static str,
    x86_64_v3: bool,
    features: CpuFeatures,
}

fn cpu_features() -> CpuFeatures {
    #[cfg(target_arch = "x86_64")]
    {
        CpuFeatures {
            avx: std::arch::is_x86_feature_detected!("avx"),
            avx2: std::arch::is_x86_feature_detected!("avx2"),
            bmi1: std::arch::is_x86_feature_detected!("bmi1"),
            bmi2: std::arch::is_x86_feature_detected!("bmi2"),
            f16c: std::arch::is_x86_feature_detected!("f16c"),
            fma: std::arch::is_x86_feature_detected!("fma"),
            lzcnt: std::arch::is_x86_feature_detected!("lzcnt"),
            movbe: std::arch::is_x86_feature_detected!("movbe"),
            xsave: std::arch::is_x86_feature_detected!("xsave"),
        }
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        CpuFeatures {
            avx: false,
            avx2: false,
            bmi1: false,
            bmi2: false,
            f16c: false,
            fma: false,
            lzcnt: false,
            movbe: false,
            xsave: false,
        }
    }
}

#[derive(Serialize)]
struct Ping {
    #[serde(rename = "type")]
    kind: &'static str,
    success: bool,
    status: &'static str,
    version: &'static str,
}

#[derive(Serialize)]
struct Analyze {
    #[serde(rename = "type")]
    kind: &'static str,
    success: bool,
    bpm: f64,
    duration_seconds: f64,
    sample_rate: u32,
    channels: usize,
}

#[derive(Serialize)]
struct DetectKey {
    #[serde(rename = "type")]
    kind: &'static str,
    success: bool,
    key: &'static str,
    mode: &'static str,
    key_label: String,
    confidence: f64,
}

#[derive(Serialize)]
struct LoudnessReply {
    #[serde(rename = "type")]
    kind: &'static str,
    success: bool,
    lufs: Option<f64>,
    peak_db: Option<f64>,
    peak_linear: f64,
    true_peak_dbtp: Option<f64>,
    true_peak_linear: f64,
    lra: Option<f64>,
    plr_db: Option<f64>,
}

#[derive(Serialize)]
struct OnsetReply {
    #[serde(rename = "type")]
    kind: &'static str,
    success: bool,
    onsets: Vec<f64>,
    strengths: Vec<f64>,
    count: usize,
    duration_seconds: f64,
    sample_rate: u32,
    channels: usize,
    threshold: f64,
    min_interval_ms: f64,
}

/// The tool's version, from the crate's package version (the app requires it non-empty).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

const COMMANDS: &str =
    "ping, cpu, analyze, detect-key, loudness, onset, song-scenes, trim, trim-range, filter-sweep, tape-stop, echo, \
     time-stretch, convert, decode, master, vox, normalize, eq, reverb, pitch-shift, filter, gain, limit";

fn round_to(v: f64, places: i32) -> f64 {
    let m = 10f64.powi(places);
    (v * m).round() / m
}

fn opt_round(v: Option<f64>) -> Option<f64> {
    v.filter(|x| x.is_finite()).map(|x| round_to(x, 2))
}

/// The `--input <path>` value of `args`; any other flag or a stray value is refused.
fn input_arg(args: &[String]) -> Result<&str, ToolError> {
    let mut input = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if a == "--input" {
            let v = it
                .next()
                .ok_or_else(|| ToolError::new("MISSING_ARGUMENT", "--input needs a path"))?;
            input = Some(v.as_str());
        } else if a.starts_with("--") {
            return Err(ToolError::new("UNKNOWN_FLAG", format!("Unknown flag: {a}")));
        } else {
            return Err(ToolError::new(
                "INVALID_ARGUMENT",
                format!("Unexpected argument: {a}"),
            ));
        }
    }
    input.ok_or_else(|| ToolError::new("MISSING_ARGUMENT", "Missing required --input <path>"))
}

/// Decode the `--input` file of `args` frame by frame: `make` builds the consumer once the
/// header is read (sample rate, channels), `feed` gives it each frame.
fn stream<T>(
    args: &[String],
    make: impl FnOnce(u32, usize) -> T,
    feed: impl FnMut(&mut T, &[f32]),
) -> Result<(T, audio::Info), ToolError> {
    let path = input_arg(args)?;
    audio::decode(Path::new(path), make, feed).map_err(|e| ToolError::new("AUDIO_FILE_ERROR", e.0))
}

fn to_line<T: Serialize>(v: &T) -> String {
    serde_json::to_string(v).expect("reply serialises")
}

/// Run one command line (without the program name); `Ok` is the stdout line.
pub fn run(args: &[String]) -> Result<String, ToolError> {
    let Some((cmd, rest)) = args.split_first() else {
        return Err(ToolError::new(
            "MISSING_ARGUMENT",
            format!("Missing command; expected one of: {COMMANDS}"),
        ));
    };
    match cmd.as_str() {
        "ping" => {
            if let Some(a) = rest.first() {
                return Err(ToolError::new("UNKNOWN_FLAG", format!("Unknown flag: {a}")));
            }
            Ok(to_line(&Ping {
                kind: "ping",
                success: true,
                status: "ok",
                version: VERSION,
            }))
        }
        "cpu" => {
            if let Some(a) = rest.first() {
                return Err(ToolError::new("UNKNOWN_FLAG", format!("Unknown flag: {a}")));
            }
            let f = cpu_features();
            let v3 = f.avx
                && f.avx2
                && f.bmi1
                && f.bmi2
                && f.f16c
                && f.fma
                && f.lzcnt
                && f.movbe
                && f.xsave;
            Ok(to_line(&Cpu {
                kind: "cpu",
                success: true,
                arch: std::env::consts::ARCH,
                x86_64_v3: v3,
                features: f,
            }))
        }
        "analyze" => {
            let (env, a) = stream(
                rest,
                |rate, _| tempo::OnsetEnvelope::new(rate),
                |e, f| e.push(audio::mono_of(f)),
            )?;
            let (env, frame_rate) = env.finish();
            Ok(to_line(&Analyze {
                kind: "analyze",
                success: true,
                bpm: tempo::estimate_bpm(&env, frame_rate, a.duration_seconds()),
                duration_seconds: round_to(a.duration_seconds(), 6),
                sample_rate: a.sample_rate,
                channels: a.channels,
            }))
        }
        "detect-key" => {
            let (c, _) = stream(
                rest,
                |rate, _| key::KeyOf::new(rate),
                |c, f| c.push(audio::mono_of(f)),
            )?;
            let k = c.finish();
            Ok(to_line(&DetectKey {
                kind: "detect-key",
                success: true,
                key: Key::NOTES[usize::from(k.tonic)],
                mode: key::mode_name(k.mode),
                key_label: k.to_string(),
                confidence: round_to(f64::from(k.confidence), 4),
            }))
        }
        "loudness" => {
            let (meter, _) = stream(rest, loudness::Meter::new, |m, f| m.push(f))?;
            let m = meter.finish();
            Ok(to_line(&LoudnessReply {
                kind: "loudness",
                success: true,
                lufs: opt_round(m.lufs),
                peak_db: opt_round(m.peak_db),
                peak_linear: round_to(m.peak_linear, 6),
                true_peak_dbtp: opt_round(m.true_peak_dbtp),
                true_peak_linear: round_to(m.true_peak_linear, 6),
                lra: opt_round(m.lra),
                plr_db: opt_round(m.plr_db),
            }))
        }
        "onset" => {
            let (onsets, a) = stream(
                rest,
                |rate, _| onset::Onsets::new(rate),
                |e, f| e.push(audio::mono_of(f)),
            )?;
            let picks = onsets.finish();
            Ok(to_line(&OnsetReply {
                kind: "onset",
                success: true,
                onsets: picks
                    .iter()
                    .map(|o| round_to(o.frame as f64 / f64::from(a.sample_rate), 6))
                    .collect(),
                strengths: picks
                    .iter()
                    .map(|o| round_to(f64::from(o.strength), 4))
                    .collect(),
                count: picks.len(),
                duration_seconds: round_to(a.duration_seconds(), 6),
                sample_rate: a.sample_rate,
                channels: a.channels,
                threshold: f64::from(onset::THRESHOLD),
                min_interval_ms: f64::from(onset::MIN_INTERVAL_MS),
            }))
        }
        "song-scenes" => chop_cli::song_scenes(rest),
        "trim" => chop_cli::trim(rest),
        "trim-range" => chop_cli::trim_range(rest),
        "filter-sweep" => chop_cli::filter_sweep(rest),
        "tape-stop" => chop_cli::tape_stop(rest),
        "echo" => chop_cli::echo(rest).map_err(ToolError::into_nested),
        "time-stretch" => chop_cli::time_stretch(rest),
        "convert" => chop_cli::convert(rest),
        "decode" => chop_cli::decode(rest),
        "master" => chop_cli::master(rest),
        "vox" => chop_cli::vox(rest).map_err(ToolError::into_stdout),
        "normalize" | "eq" | "reverb" | "pitch-shift" | "filter" | "gain" | "limit" => {
            chop_cli::process(cmd, rest)
        }
        other => Err(ToolError::new(
            "UNKNOWN_COMMAND",
            format!("Unknown command: {other}; expected one of: {COMMANDS}"),
        )),
    }
}

/// Argument handling and replies of the commands that write audio (the chop family,
/// `time-stretch`, `convert`).
mod chop_cli {
    use std::collections::HashMap;
    use std::path::Path;

    use runepact_mir::{ExpressionAxes, OccupancyWindows};
    use serde::Serialize;

    use super::{
        audio, chop, decode, master, process, resample, round_to, song_scenes, stretch, to_line,
        vox, wavout, ToolError,
    };

    /// Parsed `--flag value` / `--switch` arguments.
    struct Flags<'a> {
        values: HashMap<&'static str, &'a str>,
        switches: Vec<&'static str>,
    }

    impl<'a> Flags<'a> {
        /// Accept only `valued` flags (each takes one value) and `switches`; anything else is
        /// `UNKNOWN_FLAG` (dropped flags included) or `INVALID_ARGUMENT` (a stray value).
        fn parse(
            args: &'a [String],
            valued: &[&'static str],
            switches: &[&'static str],
        ) -> Result<Self, ToolError> {
            let mut f = Flags {
                values: HashMap::new(),
                switches: Vec::new(),
            };
            let mut it = args.iter();
            while let Some(a) = it.next() {
                if let Some(k) = valued.iter().find(|k| **k == a.as_str()) {
                    let v = it.next().ok_or_else(|| {
                        ToolError::new("MISSING_ARGUMENT", format!("{a} needs a value"))
                    })?;
                    f.values.insert(k, v.as_str());
                } else if let Some(k) = switches.iter().find(|k| **k == a.as_str()) {
                    f.switches.push(k);
                } else if a.starts_with("--") {
                    return Err(ToolError::new("UNKNOWN_FLAG", format!("Unknown flag: {a}")));
                } else {
                    return Err(ToolError::new(
                        "INVALID_ARGUMENT",
                        format!("Unexpected argument: {a}"),
                    ));
                }
            }
            Ok(f)
        }

        fn has(&self, k: &str) -> bool {
            self.values.contains_key(k)
        }

        fn str(&self, k: &str) -> Result<&'a str, ToolError> {
            self.values
                .get(k)
                .copied()
                .ok_or_else(|| ToolError::new("MISSING_ARGUMENT", format!("Missing required {k}")))
        }

        fn num(&self, k: &str) -> Result<f64, ToolError> {
            let v = self.str(k)?;
            v.parse::<f64>()
                .ok()
                .filter(|x| x.is_finite())
                .ok_or_else(|| invalid(format!("{k} must be a number, got {v}")))
        }

        /// A number in `[lo, hi]`.
        fn ranged(&self, k: &str, lo: f64, hi: f64) -> Result<f64, ToolError> {
            let v = self.num(k)?;
            if v < lo || v > hi {
                return Err(invalid(format!("{k} must be in [{lo}, {hi}], got {v}")));
            }
            Ok(v)
        }

        fn positive(&self, k: &str) -> Result<f64, ToolError> {
            let v = self.num(k)?;
            if v <= 0.0 {
                return Err(invalid(format!("{k} must be positive, got {v}")));
            }
            Ok(v)
        }

        fn count(&self, k: &str) -> Result<u32, ToolError> {
            let v = self.str(k)?;
            v.parse::<u32>()
                .ok()
                .filter(|n| *n > 0)
                .ok_or_else(|| invalid(format!("{k} must be a positive integer, got {v}")))
        }

        fn sample(&self, k: &str) -> Result<usize, ToolError> {
            let v = self.str(k)?;
            v.parse::<usize>()
                .map_err(|_| invalid(format!("{k} must be a non-negative integer, got {v}")))
        }

        /// The value of `k`, which must be one of `allowed`.
        fn choice(&self, k: &str, allowed: &[&'static str]) -> Result<&'static str, ToolError> {
            let v = self.str(k)?;
            allowed.iter().find(|a| **a == v).copied().ok_or_else(|| {
                invalid(format!("{k} must be one of {}, got {v}", allowed.join("|")))
            })
        }
    }

    fn invalid(m: String) -> ToolError {
        ToolError::new("INVALID_ARGUMENT", m)
    }

    fn read(path: &str) -> Result<chop::Buffer, ToolError> {
        chop::read(Path::new(path)).map_err(|e| ToolError::new("AUDIO_FILE_ERROR", e.0))
    }

    fn write(path: &str, buf: &chop::Buffer) -> Result<(), ToolError> {
        chop::write(Path::new(path), buf).map_err(|e| ToolError::new("OUTPUT_WRITE_ERROR", e))
    }

    #[derive(Serialize)]
    struct SongScenesReply {
        #[serde(rename = "type")]
        kind: &'static str,
        success: bool,
        scenes: Vec<SongScene>,
    }

    #[derive(Serialize)]
    struct SongScene {
        expression: ExpressionAxes,
        occupancy: OccupancyWindows,
    }

    /// `song-scenes --input --bpm --scenes <frames>:<ticks>,...`
    pub fn song_scenes(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(args, &["--input", "--bpm", "--scenes"], &[])?;
        let input = f.str("--input")?;
        let milli_bpm = (f.ranged("--bpm", 1.0, 999.0)? * 1_000.0).round() as u32;
        let parts = f
            .str("--scenes")?
            .split(',')
            .map(|part| {
                let (frames, ticks) = part.split_once(':')?;
                let (frames, ticks) = (frames.parse().ok()?, ticks.parse().ok()?);
                (frames > 0 && ticks > 0).then_some(song_scenes::Part { frames, ticks })
            })
            .collect::<Option<Vec<_>>>()
            .ok_or_else(|| invalid("--scenes must be <frames>:<ticks>,... above 0".into()))?;
        let scenes = song_scenes::of_file(Path::new(input), milli_bpm, &parts)
            .map_err(|e| ToolError::new("AUDIO_FILE_ERROR", e.0))?
            .into_iter()
            .map(|(expression, occupancy)| SongScene {
                expression,
                occupancy,
            })
            .collect();
        Ok(to_line(&SongScenesReply {
            kind: "song-scenes",
            success: true,
            scenes,
        }))
    }

    #[derive(Serialize)]
    struct TrimReply {
        #[serde(rename = "type")]
        kind: &'static str,
        success: bool,
        sample_rate: u32,
        output_beats: Vec<usize>,
        downbeat_sample: usize,
        detected_bpm: f64,
        input_beats: Vec<usize>,
        input_start_sample: usize,
    }

    /// `trim --input --output --bpm --bars --meter`.
    pub fn trim(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(
            args,
            &["--input", "--output", "--bpm", "--bars", "--meter"],
            &[],
        )?;
        let (input, output) = (f.str("--input")?, f.str("--output")?);
        let bpm = f.ranged("--bpm", 20.0, 400.0)?;
        let bars = f.count("--bars")?;
        let meter = f.count("--meter")?;
        let buf = read(input)?;
        let plan = chop::plan_trim(&buf, bpm, bars, meter);
        let out = chop::slice_padded(&buf, plan.input_start_sample, plan.length);
        write(output, &out)?;
        Ok(to_line(&TrimReply {
            kind: "trim",
            success: true,
            sample_rate: buf.sample_rate,
            downbeat_sample: plan.output_beats[0],
            output_beats: plan.output_beats,
            detected_bpm: round_to(plan.detected_bpm, 2),
            input_beats: plan.input_beats,
            input_start_sample: plan.input_start_sample,
        }))
    }

    #[derive(Serialize)]
    struct RangeReply {
        #[serde(rename = "type")]
        kind: &'static str,
        success: bool,
        output: String,
        samples: usize,
        duration_s: f64,
        sample_rate: u32,
        channels: usize,
    }

    /// `trim-range`, sample form (`--start-sample --duration-samples`) or beat form
    /// (`--start-beat --duration-beats [--reverse] [--stutter-repeats n]`). Only the frames in
    /// the range are kept while decoding.
    pub fn trim_range(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(
            args,
            &[
                "--input",
                "--output",
                "--bpm",
                "--meter",
                "--start-sample",
                "--duration-samples",
                "--start-beat",
                "--duration-beats",
                "--stutter-repeats",
            ],
            &["--reverse"],
        )?;
        let (input, output) = (f.str("--input")?, f.str("--output")?);
        let bpm = f.ranged("--bpm", 20.0, 400.0)?;
        f.count("--meter")?;
        let sample_form = f.has("--start-sample") || f.has("--duration-samples");
        let beat_form = f.has("--start-beat") || f.has("--duration-beats");
        if sample_form == beat_form {
            return Err(invalid(
                "trim-range needs either --start-sample/--duration-samples or \
                 --start-beat/--duration-beats"
                    .into(),
            ));
        }
        // The rate is needed to turn beats into frames before decoding the range.
        let rate = header_rate(input)?;
        let (start, len) = if sample_form {
            if f.switches.contains(&"--reverse") || f.has("--stutter-repeats") {
                return Err(invalid(
                    "--reverse and --stutter-repeats belong to the beat form".into(),
                ));
            }
            (f.sample("--start-sample")?, f.sample("--duration-samples")?)
        } else {
            let sb = f.ranged("--start-beat", 0.0, 1e6)?;
            let db = f.ranged("--duration-beats", 0.0, 1e6)?;
            (
                chop::beats_to_frames(sb, bpm, rate),
                chop::beats_to_frames(db, bpm, rate),
            )
        };
        if len == 0 {
            return Err(invalid("The range is empty".into()));
        }
        let have = chop::read_range(Path::new(input), start, len)
            .map_err(|e| ToolError::new("AUDIO_FILE_ERROR", e.0))?;
        if have.frames() == 0 {
            return Err(invalid(format!("--start is past the end of {input}")));
        }
        let mut out = chop::slice_padded(&have, 0, len);
        if f.switches.contains(&"--reverse") {
            chop::reverse(&mut out);
        }
        if f.has("--stutter-repeats") {
            let n = f.count("--stutter-repeats")?;
            if n as usize > len {
                return Err(invalid("--stutter-repeats is longer than the range".into()));
            }
            chop::stutter(&mut out, n as usize);
        }
        write(output, &out)?;
        Ok(to_line(&RangeReply {
            kind: "trim-range",
            success: true,
            output: output.to_string(),
            samples: out.frames(),
            duration_s: round_to(out.frames() as f64 / f64::from(out.sample_rate), 6),
            sample_rate: out.sample_rate,
            channels: out.channels,
        }))
    }

    fn header_rate(input: &str) -> Result<u32, ToolError> {
        audio::header(Path::new(input))
            .map(|h| h.sample_rate)
            .map_err(|e| ToolError::new("AUDIO_FILE_ERROR", e.0))
    }

    #[derive(Serialize)]
    struct EffectReply {
        #[serde(rename = "type")]
        kind: &'static str,
        success: bool,
        output: String,
    }

    fn effect_line(kind: &'static str, output: &str) -> String {
        to_line(&EffectReply {
            kind,
            success: true,
            output: output.to_string(),
        })
    }

    /// `filter-sweep --type highpass --start-hz --end-hz --curve exp`.
    pub fn filter_sweep(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(
            args,
            &[
                "--input",
                "--output",
                "--type",
                "--start-hz",
                "--end-hz",
                "--curve",
            ],
            &[],
        )?;
        let (input, output) = (f.str("--input")?, f.str("--output")?);
        f.choice("--type", &["highpass"])?;
        f.choice("--curve", &["exp"])?;
        let lo = f.ranged("--start-hz", 1.0, 100_000.0)?;
        let hi = f.ranged("--end-hz", 1.0, 100_000.0)?;
        let mut buf = read(input)?;
        chop::filter_sweep_highpass(&mut buf, lo, hi);
        write(output, &buf)?;
        Ok(effect_line("filter-sweep", output))
    }

    /// `tape-stop --direction stop|start --span-seconds --curve lin`.
    pub fn tape_stop(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(
            args,
            &[
                "--input",
                "--output",
                "--direction",
                "--span-seconds",
                "--curve",
            ],
            &[],
        )?;
        let (input, output) = (f.str("--input")?, f.str("--output")?);
        let dir = f.choice("--direction", &["stop", "start"])?;
        f.choice("--curve", &["lin"])?;
        let span = f.positive("--span-seconds")?;
        let buf = read(input)?;
        let frames = (span * f64::from(buf.sample_rate)).round() as usize;
        let out = chop::tape(&buf, dir == "stop", frames);
        write(output, &out)?;
        Ok(effect_line("tape-stop", output))
    }

    /// `echo --delay-seconds --feedback --mix --tail-seconds`.
    pub fn echo(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(
            args,
            &[
                "--input",
                "--output",
                "--delay-seconds",
                "--feedback",
                "--mix",
                "--tail-seconds",
            ],
            &[],
        )?;
        let (input, output) = (f.str("--input")?, f.str("--output")?);
        let delay = f.positive("--delay-seconds")?;
        let fb = f.ranged("--feedback", 0.0, 0.99)?;
        let mix = f.ranged("--mix", 0.0, 1.0)?;
        let tail = f.ranged("--tail-seconds", 0.0, 60.0)?;
        let buf = read(input)?;
        let rate = f64::from(buf.sample_rate);
        let out = chop::echo(
            &buf,
            (delay * rate).round().max(1.0) as usize,
            fb as f32,
            mix as f32,
            (tail * rate).round() as usize,
        );
        write(output, &out)?;
        Ok(effect_line("echo", output))
    }

    /// Refuse writing over the file being read (both commands stream input to output).
    fn distinct_output(input: &str, output: &str) -> Result<(), ToolError> {
        let same = match (std::fs::canonicalize(input), std::fs::canonicalize(output)) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        };
        if same {
            return Err(invalid(format!(
                "--output must not be the --input file: {output}"
            )));
        }
        Ok(())
    }

    #[derive(Serialize)]
    struct StretchReply {
        #[serde(rename = "type")]
        kind: &'static str,
        success: bool,
        output: String,
        source_bpm: f64,
        target_bpm: f64,
        rate: f64,
        duration_seconds: f64,
    }

    /// `time-stretch --input --output --source-bpm --target-bpm`: tempo times
    /// `target / source`, pitch kept. Streams input to output.
    pub fn time_stretch(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(
            args,
            &["--input", "--output", "--source-bpm", "--target-bpm"],
            &[],
        )?;
        let (input, output) = (f.str("--input")?, f.str("--output")?);
        let source = f.ranged("--source-bpm", 1.0, 1000.0)?;
        let target = f.ranged("--target-bpm", 1.0, 1000.0)?;
        let rate = target / source;
        if !(stretch::MIN_RATE..=stretch::MAX_RATE).contains(&rate) {
            return Err(invalid(format!(
                "--target-bpm / --source-bpm must be in [{}, {}], got {rate}",
                stretch::MIN_RATE,
                stretch::MAX_RATE
            )));
        }
        distinct_output(input, output)?;
        let out_path = Path::new(output);
        let mut created = false;
        let decoded = audio::decode(
            Path::new(input),
            |sr, ch| {
                created = true;
                (
                    stretch::Stretcher::new(sr, ch, rate),
                    wavout::FloatWavSink::create(out_path, sr, ch),
                )
            },
            |(s, w), fr| s.push(fr, &mut |o| w.write(o)),
        );
        let ((mut s, mut w), info) = match decoded {
            Ok(v) => v,
            Err(e) => {
                if created {
                    wavout::discard(out_path);
                }
                return Err(ToolError::new("AUDIO_FILE_ERROR", e.0));
            }
        };
        s.finish(&mut |o| w.write(o));
        let frames = w.finish().map_err(|e| {
            wavout::discard(out_path);
            ToolError::new("OUTPUT_WRITE_ERROR", e)
        })?;
        Ok(to_line(&StretchReply {
            kind: "time-stretch",
            success: true,
            output: output.to_string(),
            source_bpm: source,
            target_bpm: target,
            rate: round_to(rate, 6),
            duration_seconds: round_to(frames as f64 / f64::from(info.sample_rate), 6),
        }))
    }

    #[derive(Serialize)]
    struct ConvertReply {
        #[serde(rename = "type")]
        kind: &'static str,
        success: bool,
        output: String,
        sample_rate: u32,
        input_sample_rate: u32,
        channels: usize,
        bit_depth: u32,
        quality: &'static str,
        duration_seconds: f64,
    }

    #[derive(Serialize)]
    struct DecodeReply {
        #[serde(rename = "type")]
        kind: &'static str,
        success: bool,
        output: String,
        sample_rate: u32,
        channels: usize,
        bit_depth: u16,
        frames: u64,
        duration_seconds: f64,
    }

    /// `decode --input --output`: a FLAC file as WAV, the same samples at the same rate.
    pub fn decode(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(args, &["--input", "--output"], &[])?;
        let (input, output) = (f.str("--input")?, f.str("--output")?);
        distinct_output(input, output)?;
        let d = decode::flac_to_wav(Path::new(input), Path::new(output)).map_err(|e| match e {
            decode::Failure::Input(m) => ToolError::new("AUDIO_FILE_ERROR", m),
            decode::Failure::Output(m) => ToolError::new("OUTPUT_WRITE_ERROR", m),
        })?;
        Ok(to_line(&DecodeReply {
            kind: "decode",
            success: true,
            output: output.to_string(),
            sample_rate: d.sample_rate,
            channels: d.channels,
            bit_depth: d.bit_depth,
            frames: d.frames,
            duration_seconds: round_to(d.frames as f64 / f64::from(d.sample_rate), 6),
        }))
    }

    /// Lowest and highest accepted `--sample-rate`.
    const RATE_RANGE: (u32, u32) = (8_000, 384_000);

    /// `convert --input --output --sample-rate <n> [--bit-depth 32] [--quality best]`:
    /// band-limited resampling to float32, duration kept. Streams input to output.
    pub fn convert(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(
            args,
            &[
                "--input",
                "--output",
                "--sample-rate",
                "--bit-depth",
                "--quality",
            ],
            &[],
        )?;
        let (input, output) = (f.str("--input")?, f.str("--output")?);
        let rate_s = f.str("--sample-rate")?;
        let out_rate = rate_s
            .parse::<u32>()
            .ok()
            .filter(|r| (RATE_RANGE.0..=RATE_RANGE.1).contains(r))
            .ok_or_else(|| {
                invalid(format!(
                    "--sample-rate must be an integer in [{}, {}], got {rate_s}",
                    RATE_RANGE.0, RATE_RANGE.1
                ))
            })?;
        // Float32 is the only output either caller asks for.
        if f.has("--bit-depth") {
            f.choice("--bit-depth", &["32"])?;
        }
        // One converter, the band-limited one: `best` names it, and no lower quality is offered
        // (the export caller refuses a silent downgrade, census §3.14).
        let quality = match f.values.get("--quality") {
            None | Some(&"best") => "best",
            Some(q) => {
                return Err(ToolError::new(
                    "INVALID_QUALITY",
                    format!("--quality must be best, got {q}"),
                ))
            }
        };
        distinct_output(input, output)?;
        let out_path = Path::new(output);
        let mut created = false;
        let decoded = audio::decode(
            Path::new(input),
            |sr, ch| {
                created = true;
                (
                    resample::Resampler::new(sr, out_rate, ch),
                    wavout::FloatWavSink::create(out_path, out_rate, ch),
                )
            },
            |(r, w), fr| r.push(fr, &mut |o| w.write(o)),
        );
        let ((mut r, mut w), info) = match decoded {
            Ok(v) => v,
            Err(e) => {
                if created {
                    wavout::discard(out_path);
                }
                return Err(ToolError::new("AUDIO_FILE_ERROR", e.0));
            }
        };
        r.finish(&mut |o| w.write(o));
        let frames = w.finish().map_err(|e| {
            wavout::discard(out_path);
            ToolError::new("OUTPUT_WRITE_ERROR", e)
        })?;
        Ok(to_line(&ConvertReply {
            kind: "convert",
            success: true,
            output: output.to_string(),
            sample_rate: out_rate,
            input_sample_rate: info.sample_rate,
            channels: info.channels,
            bit_depth: 32,
            quality,
            duration_seconds: round_to(frames as f64 / f64::from(out_rate), 6),
        }))
    }

    /// A `master` number: `default` when absent, `INVALID_NUMBER` when not a number, then in
    /// `[lo, hi]`.
    fn master_num(f: &Flags, k: &str, default: f64, lo: f64, hi: f64) -> Result<f64, ToolError> {
        let Some(v) = f.values.get(k) else {
            return Ok(default);
        };
        let x = v
            .parse::<f64>()
            .ok()
            .filter(|x| x.is_finite())
            .ok_or_else(|| {
                ToolError::new("INVALID_NUMBER", format!("{k} must be a number, got {v}"))
            })?;
        if x < lo || x > hi {
            return Err(invalid(format!("{k} must be in [{lo}, {hi}], got {x}")));
        }
        Ok(x)
    }

    /// `master --in --out [--target-lufs -14] [--ceiling-dbtp -1] [--bit-depth 24|16|32f]
    /// [--dither tpdf|none] [--seed 0]`.
    pub fn master(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(
            args,
            &[
                "--in",
                "--out",
                "--target-lufs",
                "--ceiling-dbtp",
                "--bit-depth",
                "--dither",
                "--seed",
            ],
            &[],
        )?;
        let (input, output) = (f.str("--in")?, f.str("--out")?);
        let target_lufs = master_num(&f, "--target-lufs", -14.0, -60.0, -1.0)?;
        let ceiling_dbtp = master_num(&f, "--ceiling-dbtp", -1.0, -20.0, 0.0)?;
        let format = if f.has("--bit-depth") {
            match f.choice("--bit-depth", &["24", "16", "32f"])? {
                "16" => master::OutFormat::Pcm16,
                "32f" => master::OutFormat::Float32,
                _ => master::OutFormat::Pcm24,
            }
        } else {
            master::OutFormat::Pcm24
        };
        let dither = if f.has("--dither") {
            f.choice("--dither", &["tpdf", "none"])? == "tpdf"
        } else {
            true
        };
        if !dither && format != master::OutFormat::Float32 {
            return Err(invalid(
                "--dither none is only for --bit-depth 32f (16 and 24 bit are always dithered)"
                    .into(),
            ));
        }
        let seed = match f.values.get("--seed") {
            None => 0,
            Some(v) => v.parse::<u64>().map_err(|_| {
                ToolError::new(
                    "INVALID_NUMBER",
                    format!("--seed must be a non-negative integer, got {v}"),
                )
            })?,
        };
        distinct_output(input, output)?;
        let report = master::master(
            Path::new(input),
            Path::new(output),
            &master::Settings {
                target_lufs,
                ceiling_dbtp,
                format,
                dither,
                seed,
            },
        )
        .map_err(|e| ToolError::new(e.code, e.message))?;
        Ok(to_line(&report))
    }

    #[derive(Serialize)]
    struct VoxReply {
        #[serde(rename = "type")]
        kind: &'static str,
        success: bool,
        output: String,
        sample_rate: u32,
        duration_seconds: f64,
        syllables: usize,
        unvoiced_indices: Vec<usize>,
    }

    /// `vox --spec <spec.json> --output <wav>`.
    pub fn vox(args: &[String]) -> Result<String, ToolError> {
        let f = Flags::parse(args, &["--spec", "--output"], &[])?;
        let (spec_path, output) = (f.str("--spec")?, f.str("--output")?);
        let text = std::fs::read_to_string(spec_path).map_err(|e| {
            ToolError::new(
                "INVALID_SPEC",
                format!("Could not read spec {spec_path}: {e}"),
            )
        })?;
        let spec: vox::Spec = serde_json::from_str(&text).map_err(|e| {
            ToolError::new(
                "INVALID_SPEC",
                format!("Could not parse spec {spec_path}: {e}"),
            )
        })?;
        let conv = |e: vox::VoxError| ToolError::new(e.code, e.message);
        vox::validate(&spec).map_err(conv)?;
        let r = vox::render(&spec).map_err(conv)?;
        let frames = r.samples.len();
        let buf = chop::Buffer {
            sample_rate: spec.sample_rate,
            channels: 1,
            data: r.samples,
        };
        if let Err(e) = write(output, &buf) {
            wavout::discard(Path::new(output));
            return Err(e);
        }
        Ok(to_line(&VoxReply {
            kind: "vox",
            success: true,
            output: output.to_string(),
            sample_rate: spec.sample_rate,
            duration_seconds: round_to(frames as f64 / f64::from(spec.sample_rate), 6),
            syllables: spec.syllables.len(),
            unvoiced_indices: r.unvoiced,
        }))
    }

    /// Stream `input` through the effect `make` builds (from the header's rate and channels)
    /// into a float32 `output`; a failed output is removed.
    fn run_effect<E: process::Effect>(
        input: &str,
        output: &str,
        make: impl FnOnce(u32, usize) -> E,
    ) -> Result<(), ToolError> {
        let out_path = Path::new(output);
        let mut created = false;
        let decoded = audio::decode(
            Path::new(input),
            |sr, ch| {
                created = true;
                (make(sr, ch), wavout::FloatWavSink::create(out_path, sr, ch))
            },
            |(e, w), fr| e.push(fr, &mut |o| w.write(o)),
        );
        let ((mut e, mut w), _) = match decoded {
            Ok(v) => v,
            Err(err) => {
                if created {
                    wavout::discard(out_path);
                }
                return Err(ToolError::new("AUDIO_FILE_ERROR", err.0));
            }
        };
        e.finish(&mut |o| w.write(o));
        w.finish().map_err(|err| {
            wavout::discard(out_path);
            ToolError::new("OUTPUT_WRITE_ERROR", err)
        })?;
        Ok(())
    }

    /// The gated integrated loudness of `input` (one streamed pass), LUFS; `None` when there is
    /// none (silence, under one 400 ms block, below the absolute gate).
    fn integrated_lufs(input: &str) -> Result<Option<f64>, ToolError> {
        audio::decode(
            Path::new(input),
            crate::loudness::Meter::loudness_only,
            |m, fr| m.push(fr),
        )
        .map(|(m, _)| m.finish().lufs)
        .map_err(|e| ToolError::new("AUDIO_FILE_ERROR", e.0))
    }

    /// A frequency flag that must lie strictly between 0 and the input's Nyquist frequency.
    fn under_nyquist(k: &str, hz: f64, rate: u32) -> Result<(), ToolError> {
        let nyquist = f64::from(rate) / 2.0;
        if hz <= 0.0 || hz >= nyquist {
            return Err(invalid(format!(
                "{k} must be in (0, {nyquist}) Hz for this {rate} Hz input, got {hz}"
            )));
        }
        Ok(())
    }

    /// The `process_audio` ops: `normalize`, `eq`, `reverb`, `pitch-shift`, `filter`, `gain`,
    /// `limit`.
    pub fn process(cmd: &str, args: &[String]) -> Result<String, ToolError> {
        let extra: &[&'static str] = match cmd {
            "eq" => &["--freq", "--gain-db"],
            "reverb" => &["--room-size", "--wet-level"],
            "pitch-shift" => &["--semitones"],
            "filter" => &["--type", "--cutoff-hz"],
            "gain" => &["--db"],
            _ => &[],
        };
        let mut valued = vec!["--input", "--output"];
        valued.extend_from_slice(extra);
        let f = Flags::parse(args, &valued, &[])?;
        let (input, output) = (f.str("--input")?, f.str("--output")?);
        let (kind, result) = match cmd {
            "normalize" => {
                distinct_output(input, output)?;
                let gain = process::normalize_gain(integrated_lufs(input)?);
                (
                    "normalize",
                    run_effect(input, output, |_, _| process::Gain::new(gain)),
                )
            }
            "gain" => {
                let (lo, hi) = process::GAIN_RANGE;
                let db = f.ranged("--db", lo, hi)?;
                distinct_output(input, output)?;
                let g = process::db_to_lin(db);
                (
                    "gain",
                    run_effect(input, output, |_, _| process::Gain::new(g)),
                )
            }
            "eq" => {
                let freq: f64 = f
                    .choice("--freq", &process::EQ_FREQS)?
                    .parse()
                    .expect("listed frequencies are numbers");
                let (lo, hi) = process::EQ_GAIN_RANGE;
                let gain_db = f.ranged("--gain-db", lo, hi)?;
                under_nyquist("--freq", freq, header_rate(input)?)?;
                distinct_output(input, output)?;
                let r = run_effect(input, output, |sr, ch| {
                    process::Biquads::new(vec![process::eq_band(freq, f64::from(sr), gain_db)], ch)
                });
                ("eq", r)
            }
            "filter" => {
                let low = f.choice("--type", &["lowpass", "highpass"])? == "lowpass";
                let cutoff = f.num("--cutoff-hz")?;
                under_nyquist("--cutoff-hz", cutoff, header_rate(input)?)?;
                distinct_output(input, output)?;
                let r = run_effect(input, output, |sr, ch| {
                    process::Biquads::new(process::butterworth4(cutoff, f64::from(sr), low), ch)
                });
                ("filter", r)
            }
            "pitch-shift" => {
                let (lo, hi) = process::SEMITONE_RANGE;
                let st = f.ranged("--semitones", lo, hi)?;
                distinct_output(input, output)?;
                let r = run_effect(input, output, |sr, ch| process::PitchShift::new(sr, ch, st));
                ("pitch-shift", r)
            }
            "reverb" => {
                let room = if f.has("--room-size") {
                    f.ranged("--room-size", 0.0, 1.0)?
                } else {
                    process::DEFAULT_ROOM_SIZE
                };
                let wet = if f.has("--wet-level") {
                    f.ranged("--wet-level", 0.0, 1.0)?
                } else {
                    process::DEFAULT_WET_LEVEL
                };
                distinct_output(input, output)?;
                let r = run_effect(input, output, |sr, ch| {
                    process::Reverb::new(sr, ch, room, wet)
                });
                ("reverb", r)
            }
            _ => {
                distinct_output(input, output)?;
                ("limit", run_effect(input, output, process::Limit::new))
            }
        };
        result?;
        Ok(effect_line(kind, output))
    }
}
