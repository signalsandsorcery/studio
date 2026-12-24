//! `decode`: a FLAC file (RFC 9639) as a WAV with the same samples.
//!
//! 1 to 8 channels of 4 to 24 bits, at the file's own rate. Up to 16 bits become a 16-bit WAV, more become a 24-bit
//! one; a depth in between is shifted up, so no sample loses or gains anything. The reader checks every frame's
//! checksums and that the frames follow each other; a file that fails is refused whole. An ID3v2 tag in front is skipped.
//!
//! The WAV is written beside the output and renamed when it is complete, so a failure leaves nothing behind and does
//! not touch a file that was there.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use scriptorium_flac::{FlacError, Reader};

use crate::wavout::{self, WavSink};

/// The reader needs the whole file in memory: above this size (512 MB, over an hour of stereo) it is refused.
pub const MAX_BYTES: u64 = 512 << 20;

/// The most sound a WAV can hold (its sizes have 32 bits), with room for the header.
const MAX_WAV_BYTES: u64 = u32::MAX as u64 - 4096;

/// What was written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Decoded {
    pub sample_rate: u32,
    pub channels: usize,
    pub bit_depth: u16,
    pub frames: u64,
}

/// Why nothing was written, in words for the person who chose the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    /// The input.
    Input(String),
    /// The output.
    Output(String),
}

/// Write the FLAC file `input` to `output` as WAV.
pub fn flac_to_wav(input: &Path, output: &Path) -> Result<Decoded, Failure> {
    let name = input
        .file_name()
        .unwrap_or(input.as_os_str())
        .to_string_lossy();
    let bytes = read(input, &name)?;
    let mut reader = Reader::new(bytes).map_err(|e| Failure::Input(refusal(&name, &e, None)))?;
    let info = reader.info().clone();
    let (rate, channels, bits) = (
        info.sample_rate,
        usize::from(info.channels),
        info.bits_per_sample,
    );
    let bit_depth: u16 = if bits <= 16 { 16 } else { 24 };
    let up = bit_depth - u16::from(bits);
    let full_scale = 1i32 << (bits - 1);
    let frame_bytes = channels as u64 * u64::from(bit_depth / 8);

    let part = part_of(output);
    let mut wav = WavSink::create_pcm(&part, rate, channels, bit_depth);
    let decoded = (|| {
        let mut interleaved = Vec::new();
        loop {
            let at = reader.position() as f64 / f64::from(rate);
            let damaged = |e: &FlacError| Failure::Input(refusal(&name, e, Some(at)));
            let Some(frame) = reader.next_frame().map_err(|e| damaged(&e))? else {
                break;
            };
            if reader.position() * frame_bytes > MAX_WAV_BYTES {
                return Err(Failure::Input(format!(
                    "\"{name}\" is too long: as WAV it would be over 4 GB. Cut it into shorter pieces."
                )));
            }
            interleaved.clear();
            for i in 0..frame.first().map_or(0, Vec::len) {
                for channel in &frame {
                    let s = channel[i];
                    if s < -full_scale || s >= full_scale {
                        return Err(damaged(&FlacError::SampleRange));
                    }
                    interleaved.push(s << up);
                }
            }
            wav.write(&interleaved);
        }
        if reader.position() == 0 {
            return Err(Failure::Input(format!("\"{name}\" holds no sound.")));
        }
        Ok(())
    })();
    let done = decoded
        .and_then(|()| wav.finish().map_err(Failure::Output))
        .and_then(|_| {
            std::fs::rename(&part, output).map_err(|e| {
                Failure::Output(format!("Could not write WAV {}: {e}", output.display()))
            })
        });
    if let Err(e) = done {
        wavout::discard(&part);
        return Err(e);
    }
    Ok(Decoded {
        sample_rate: rate,
        channels,
        bit_depth,
        frames: reader.position(),
    })
}

/// The file's bytes from where the FLAC begins: refused unread when it is not FLAC or too large.
fn read(input: &Path, name: &str) -> Result<Vec<u8>, Failure> {
    if !input.is_file() {
        return Err(Failure::Input(format!(
            "Input file not found: {}",
            input.display()
        )));
    }
    let io = |e: std::io::Error| Failure::Input(format!("\"{name}\" could not be read: {e}"));
    let mut file = File::open(input).map_err(io)?;
    let whole = file.metadata().map_err(io)?.len();
    let mut start = 0;
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        file.seek(SeekFrom::Start(start)).map_err(io)?;
        file.by_ref().take(10).read_to_end(&mut bytes).map_err(io)?;
        let Some(tag) = id3v2_len(&bytes) else { break };
        start += tag;
        if start > whole {
            return Err(Failure::Input(format!(
                "\"{name}\" is damaged or incomplete: the ID3 tag before its sound is longer than the file. Copy or download it again."
            )));
        }
    }
    if !bytes.starts_with(b"fLaC") {
        return Err(Failure::Input(refusal(name, &FlacError::BadMagic, None)));
    }
    file.seek(SeekFrom::Start(start)).map_err(io)?;
    bytes.clear();
    let size = whole - start;
    if size > MAX_BYTES {
        return Err(Failure::Input(format!(
            "\"{name}\" is too large: {} MB, and at most {} MB can be read. Cut it into shorter pieces or save it as WAV.",
            size.div_ceil(1 << 20),
            MAX_BYTES >> 20
        )));
    }
    bytes.reserve_exact(size as usize);
    file.take(MAX_BYTES).read_to_end(&mut bytes).map_err(io)?;
    Ok(bytes)
}

/// The length of the ID3v2 tag that begins with `head`, its own 10 bytes and a footer included. FLAC has tags of its own,
/// but some programs put this one in front.
fn id3v2_len(head: &[u8]) -> Option<u64> {
    let [b'I', b'D', b'3', _, _, flags, size @ ..] = head else {
        return None;
    };
    let size: [u8; 4] = size.try_into().ok()?;
    if size.iter().any(|b| *b > 0x7F) {
        return None;
    }
    let len = size.iter().fold(0, |len, b| len << 7 | u64::from(*b));
    let footer = if flags & 0x10 != 0 { 10 } else { 0 };
    Some(10 + len + footer)
}

/// The sentence for a file the reader refuses, `at` seconds into its sound.
fn refusal(name: &str, e: &FlacError, at: Option<f64>) -> String {
    match e {
        FlacError::BadMagic => format!("\"{name}\" is not a FLAC file."),
        FlacError::UnsupportedFormat(why) => {
            format!("\"{name}\" is a kind of FLAC that cannot be read here: {why}.")
        }
        _ => {
            let place = at.map_or(String::new(), |s| format!(" (good up to {s:.1} seconds)"));
            format!("\"{name}\" is damaged or incomplete{place}. Copy or download it again.")
        }
    }
}

/// The unfinished output, beside the finished one.
fn part_of(output: &Path) -> PathBuf {
    let mut name = output.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}.part", std::process::id()));
    output.with_file_name(name)
}
