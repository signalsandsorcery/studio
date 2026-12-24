//! `decode`: a FLAC file comes back as a WAV with the same samples, and a file that cannot be read leaves nothing
//! behind.

mod common;
use common::*;

use std::path::{Path, PathBuf};

fn s(p: &Path) -> &str {
    p.to_str().unwrap()
}

/// `n` samples for each of `channels`, interleaved, from the lowest to the highest value `bits` can hold.
fn noise(n: usize, channels: usize, bits: u32) -> Vec<i32> {
    let mut x = 0x2545_F491u32;
    let mut out: Vec<i32> = (0..n * channels)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            (x as i32) >> (32 - bits)
        })
        .collect();
    out[0] = -(1 << (bits - 1));
    out[1] = (1 << (bits - 1)) - 1;
    out
}

fn crc(bytes: &[u8], width: u32, poly: u32) -> u32 {
    let (top, mask) = (1u32 << (width - 1), (1u32 << width) - 1);
    bytes.iter().fold(0, |mut c, b| {
        c ^= u32::from(*b) << (width - 8);
        for _ in 0..8 {
            c = if c & top != 0 {
                (c << 1) ^ poly
            } else {
                c << 1
            } & mask;
        }
        c
    })
}

/// A FLAC stream of any channel count, its samples stored as they are (RFC 9639, verbatim subframes): the component's
/// own writer makes stereo only. `bits` is 8, 16 or 24.
fn verbatim(interleaved: &[i32], rate: u32, channels: usize, bits: u32, block: usize) -> Vec<u8> {
    let total = (interleaved.len() / channels) as u64;
    let mut out = b"fLaC\x80\x00\x00\x22".to_vec();
    out.extend((block as u16).to_be_bytes().repeat(2));
    out.extend([0; 6]);
    let packed =
        u64::from(rate) << 44 | (channels as u64 - 1) << 41 | (u64::from(bits) - 1) << 36 | total;
    out.extend(packed.to_be_bytes());
    out.extend([0; 16]);
    for (number, frame) in interleaved.chunks(block * channels).enumerate() {
        assert!(number < 128);
        let mut f = vec![0xFF, 0xF8, 0x70, (channels as u8 - 1) << 4, number as u8];
        f.extend(((frame.len() / channels - 1) as u16).to_be_bytes());
        f.push(crc(&f, 8, 0x07) as u8);
        for c in 0..channels {
            f.push(0x02);
            for v in frame.iter().skip(c).step_by(channels) {
                f.extend(&v.to_be_bytes()[4 - bits as usize / 8..]);
            }
        }
        let sum = crc(&f, 16, 0x8005) as u16;
        f.extend(sum.to_be_bytes());
        out.extend(f);
    }
    out
}

/// A folder of its own, so that anything left behind is seen.
fn folder(name: &str) -> PathBuf {
    let d = scratch(name);
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn names(d: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(d)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    v.sort();
    v
}

/// Decode `flac`: the reply, the WAV's format and its samples.
fn decode(flac: &[u8]) -> (serde_json::Value, hound::WavSpec, Vec<i32>) {
    let d = folder("decode");
    let (i, o) = (d.join("in.flac"), d.join("out.wav"));
    std::fs::write(&i, flac).unwrap();
    let r = run(&["decode", "--input", s(&i), "--output", s(&o)]);
    assert_eq!(r.code, 0, "{}", r.stderr);
    assert!(r.stderr.is_empty(), "{}", r.stderr);
    assert_eq!(names(&d), ["in.flac", "out.wav"]);
    let mut w = hound::WavReader::open(&o).unwrap();
    let spec = w.spec();
    let samples = w.samples::<i32>().map(Result::unwrap).collect();
    std::fs::remove_dir_all(&d).unwrap();
    (
        serde_json::from_str(r.stdout.trim()).unwrap(),
        spec,
        samples,
    )
}

/// Decode a file that is refused, over an output that exists: the sentence. Nothing is left and nothing is touched.
fn refused(name: &str, bytes: &[u8]) -> String {
    let d = folder("refused");
    let (i, o) = (d.join(name), d.join("out.wav"));
    std::fs::write(&i, bytes).unwrap();
    std::fs::write(&o, b"was here").unwrap();
    let r = run(&["decode", "--input", s(&i), "--output", s(&o)]);
    assert_eq!(r.code, 1, "{}", r.stdout);
    let mut there = vec![name.to_string(), "out.wav".to_string()];
    there.sort();
    assert_eq!(names(&d), there, "nothing is left behind");
    assert_eq!(std::fs::read(&o).unwrap(), b"was here");
    std::fs::remove_dir_all(&d).unwrap();
    let e: serde_json::Value = serde_json::from_str(r.stderr.trim()).unwrap();
    assert_eq!(e["code"], "AUDIO_FILE_ERROR", "{e}");
    e["message"].as_str().unwrap().to_string()
}

#[test]
fn stereo_comes_back_sample_for_sample() {
    for bits in [16u8, 24] {
        let sound = noise(10_000, 2, bits.into());
        let flac = scriptorium_flac::encode_stereo(&sound, 44_100, bits, 4096).unwrap();
        let (reply, spec, samples) = decode(&flac);
        assert_eq!(samples, sound, "{bits} bits");
        assert_eq!((spec.channels, spec.sample_rate), (2, 44_100));
        assert_eq!(spec.bits_per_sample, u16::from(bits));
        assert_eq!(spec.sample_format, hound::SampleFormat::Int);
        assert_eq!(reply["type"], "decode");
        assert_eq!(reply["success"], true);
        assert_eq!(reply["sample_rate"], 44_100);
        assert_eq!(reply["channels"], 2);
        assert_eq!(reply["bit_depth"], bits);
        assert_eq!(reply["frames"], 10_000);
        assert_eq!(reply["duration_seconds"], 0.226757);
    }
}

#[test]
fn mono_and_six_channels_come_back_in_their_order() {
    for channels in [1, 6] {
        for bits in [16, 24] {
            let sound = noise(5_000, channels, bits);
            let (_, spec, samples) = decode(&verbatim(&sound, 96_000, channels, bits, 1_024));
            assert_eq!(samples, sound, "{channels} channels of {bits} bits");
            assert_eq!(usize::from(spec.channels), channels);
            assert_eq!(spec.sample_rate, 96_000);
        }
    }
}

#[test]
fn eight_bits_become_sixteen_at_the_same_level() {
    let sound = noise(3_000, 1, 8);
    let (_, spec, samples) = decode(&verbatim(&sound, 48_000, 1, 8, 1_024));
    assert_eq!(spec.bits_per_sample, 16);
    assert_eq!(samples, sound.iter().map(|v| v * 256).collect::<Vec<_>>());
}

#[test]
fn a_cut_or_changed_file_is_refused_and_leaves_nothing() {
    let sound = noise(48_000, 2, 16);
    let flac = scriptorium_flac::encode_stereo(&sound, 48_000, 16, 4_800).unwrap();
    let says = refused("cut.flac", &flac[..flac.len() / 2]);
    assert!(
        says.starts_with("\"cut.flac\" is damaged or incomplete (good up to 0."),
        "{says}"
    );
    let mut changed = flac.clone();
    let middle = flac.len() / 2;
    changed[middle] ^= 0x10;
    assert!(refused("changed.flac", &changed).contains("is damaged or incomplete"));
    // The header alone, and a header that ends early.
    assert!(refused("header.flac", &flac[..42]).contains("good up to 0.0 seconds"));
    assert!(refused("short.flac", &flac[..20]).contains("is damaged or incomplete."));
}

#[test]
fn a_file_that_is_not_flac_or_holds_nothing_is_named() {
    assert_eq!(
        refused("song.flac", b"RIFF\0\0\0\0WAVEfmt "),
        "\"song.flac\" is not a FLAC file."
    );
    assert_eq!(
        refused("empty.flac", b""),
        "\"empty.flac\" is not a FLAC file."
    );
    let silent = verbatim(&[], 48_000, 1, 16, 1_024);
    assert_eq!(
        refused("none.flac", &silent),
        "\"none.flac\" holds no sound."
    );
}

#[test]
fn an_id3_tag_in_front_is_skipped() {
    let sound = noise(3_000, 2, 16);
    let flac = scriptorium_flac::encode_stereo(&sound, 48_000, 16, 1_024).unwrap();
    // 300 bytes of tag, its size in 7 bits a byte; with a footer it is 10 longer.
    let tag = |flags: u8, more: usize| {
        let mut tag = vec![b'I', b'D', b'3', 4, 0, flags, 0, 0, 2, 44];
        tag.resize(310 + more, 0);
        tag
    };
    for before in [tag(0, 0), tag(0x10, 10), [tag(0, 0), tag(0, 0)].concat()] {
        assert_eq!(decode(&[&before[..], &flac].concat()).2, sound);
    }
    assert_eq!(
        refused("long.flac", &[&tag(0, 0)[..200], &flac[..50]].concat()),
        "\"long.flac\" is damaged or incomplete: the ID3 tag before its sound is longer than the file. Copy or download it again."
    );
    for (name, rest) in [("song.flac", &b"\xFF\xFBmp3 frames"[..]), ("tag.flac", b"")] {
        let says = refused(name, &[&tag(0, 0)[..], rest].concat());
        assert_eq!(says, format!("\"{name}\" is not a FLAC file."));
    }
    // Not a size: its bytes have 7 bits.
    let says = refused("odd.flac", b"ID3\x04\0\0\x80\0\0\0fLaC");
    assert_eq!(says, "\"odd.flac\" is not a FLAC file.");
}

#[test]
fn a_file_over_the_limit_is_refused_with_its_size() {
    let d = folder("large");
    let (i, o) = (d.join("long.flac"), d.join("out.wav"));
    std::fs::write(&i, b"fLaC").unwrap();
    let f = std::fs::OpenOptions::new().write(true).open(&i).unwrap();
    f.set_len((600 << 20) + 1).unwrap();
    let r = run(&["decode", "--input", s(&i), "--output", s(&o)]);
    assert_eq!(r.code, 1);
    let e: serde_json::Value = serde_json::from_str(r.stderr.trim()).unwrap();
    let says = e["message"].as_str().unwrap();
    assert!(says.contains("601 MB") && says.contains("512 MB"), "{says}");
    assert_eq!(names(&d), ["long.flac"]);
    std::fs::remove_dir_all(&d).unwrap();
}

#[test]
fn sound_that_does_not_match_its_own_checksum_is_refused() {
    for bits in [16, 24] {
        let flac =
            scriptorium_flac::encode_stereo(&noise(5_000, 2, bits.into()), 48_000, bits, 1_024)
                .unwrap();
        let says =
            "is damaged: its sound does not match its own checksum. Copy or download it again.";
        // Every frame is good, and the header names fewer samples than there are.
        let mut fewer = flac.clone();
        fewer[25] -= 1;
        assert_eq!(refused("a.flac", &fewer), format!("\"a.flac\" {says}"));
        let mut other = flac.clone();
        other[41] ^= 1;
        assert_eq!(refused("b.flac", &other), format!("\"b.flac\" {says}"));
        // A file without a checksum is read.
        let mut none = fewer;
        none[26..42].fill(0);
        assert_eq!(decode(&none).0["frames"], 4_999);
    }
}

#[test]
fn more_than_three_hours_are_refused_by_the_header_and_by_the_sound() {
    // One sample a second.
    let hours = |seconds: usize| verbatim(&vec![5; seconds], 1, 1, 16, 1_000);
    assert_eq!(decode(&hours(10_800)).2.len(), 10_800);
    let long = "is longer than 3 hours. Cut it into shorter pieces.";
    let mut flac = hours(10_801);
    // The header is enough: the sound behind it is not looked at.
    assert_eq!(refused("a.flac", &flac[..50]), format!("\"a.flac\" {long}"));
    // The header does not name the length.
    flac[21] &= 0xF0;
    flac[22..26].fill(0);
    assert_eq!(refused("b.flac", &flac), format!("\"b.flac\" {long}"));
}

#[test]
fn the_arguments_and_an_unwritable_output_are_checked() {
    let d = folder("arguments");
    let i = d.join("in.flac");
    let flac = scriptorium_flac::encode_stereo(&noise(100, 2, 16), 48_000, 16, 64).unwrap();
    std::fs::write(&i, &flac).unwrap();
    let nowhere = d.join("no-folder").join("out.wav");
    for (args, code) in [
        (vec!["--input", s(&i)], "MISSING_ARGUMENT"),
        (
            vec!["--input", s(&i), "--output", s(&i)],
            "INVALID_ARGUMENT",
        ),
        (
            vec!["--input", s(&i), "--output", s(&nowhere)],
            "OUTPUT_WRITE_ERROR",
        ),
        (
            vec!["--input", s(&nowhere), "--output", s(&i)],
            "AUDIO_FILE_ERROR",
        ),
        (vec!["--input", s(&i), "--rate", "1"], "UNKNOWN_FLAG"),
    ] {
        let r = run(&[&["decode"], &args[..]].concat());
        assert_eq!(r.code, 1, "{args:?}");
        let e: serde_json::Value = serde_json::from_str(r.stderr.trim()).unwrap();
        assert_eq!(e["code"], code, "{args:?}: {e}");
    }
    assert_eq!(
        std::fs::read(&i).unwrap(),
        flac,
        "the input is never written"
    );
    std::fs::remove_dir_all(&d).unwrap();
}
