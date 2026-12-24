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
use std::sync::mpsc::{sync_channel, SyncSender};
use std::thread::JoinHandle;

use scriptorium_flac::{FlacError, Reader};

use crate::free_space;
use crate::md5::Md5;
use crate::wavout::{self, WavSink};

/// The reader needs the whole file in memory: above this size (512 MB, over an hour of stereo) it is refused.
pub const MAX_BYTES: u64 = 512 << 20;

/// The most sound a WAV can hold (its sizes have 32 bits), with room for the header.
const MAX_WAV_BYTES: u64 = u32::MAX as u64 - 4096;

/// The longest sound that is read. A few bytes of FLAC can stand for hours of silence, so what counts is what was decoded.
const MAX_HOURS: u32 = 3;

/// The room on the disk is looked at again after this much was written.
const ROOM_STEP: u64 = 64 << 20;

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
    decode(input, output, free_space::free)
}

/// `free` says how many bytes a folder's disk has room for.
fn decode(
    input: &Path,
    output: &Path,
    free: impl Fn(&Path) -> Option<u64>,
) -> Result<Decoded, Failure> {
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

    let most = u64::from(rate) * 3_600 * u64::from(MAX_HOURS);
    let too_long = || {
        Failure::Input(format!(
            "\"{name}\" is longer than {MAX_HOURS} hours. Cut it into shorter pieces."
        ))
    };
    if info.total_samples > most {
        return Err(too_long());
    }
    let folder = output.parent().filter(|p| !p.as_os_str().is_empty());
    let folder = folder.unwrap_or(Path::new("."));
    let mut look_at = 0;

    let part = part_of(output);
    let mut wav = WavSink::create_pcm(&part, rate, channels, bit_depth);
    let decoded = (|| {
        let mut interleaved = Vec::new();
        let sum = (info.md5 != [0; 16]).then(|| Sum::start(bits));
        loop {
            let at_frame = reader.position();
            let at = at_frame as f64 / f64::from(rate);
            let damaged = |e: &FlacError| Failure::Input(refusal(&name, e, Some(at)));
            let Some(frame) = reader.next_frame().map_err(|e| damaged(&e))? else {
                break;
            };
            if reader.position() > most {
                return Err(too_long());
            }
            let bytes = reader.position() * frame_bytes;
            if bytes > look_at {
                // All that is left to write, or the next step if the header does not name the length.
                let end = match info.total_samples {
                    0 => bytes + ROOM_STEP,
                    total => total * frame_bytes,
                };
                let needs = end - (at_frame * frame_bytes);
                if let Some(room) = free(folder).filter(|room| *room < needs) {
                    let mb = |bytes: u64| bytes.div_ceil(1 << 20);
                    return Err(Failure::Output(format!(
                        "There is not enough room on the disk for \"{name}\": it needs {} MB more, and {} MB are free.",
                        mb(needs),
                        room >> 20
                    )));
                }
                look_at = bytes + ROOM_STEP;
            }
            if bytes > MAX_WAV_BYTES {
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
            if let Some(sum) = &sum {
                sum.add(frame);
            }
        }
        if reader.position() == 0 {
            return Err(Failure::Input(format!("\"{name}\" holds no sound.")));
        }
        if sum.is_some_and(|sum| sum.finish() != info.md5) {
            return Err(Failure::Input(format!(
                "\"{name}\" is damaged: its sound does not match its own checksum. Copy or download it again."
            )));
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

/// The checksum of the sound, made on a thread of its own: it takes a third as long as the rest.
struct Sum {
    frames: SyncSender<Vec<Vec<i32>>>,
    thread: JoinHandle<[u8; 16]>,
}

impl Sum {
    fn start(bits: u8) -> Self {
        // A few frames wait at most, so a slow sum holds the decoder back and not the memory.
        let (frames, next) = sync_channel::<Vec<Vec<i32>>>(16);
        let thread = std::thread::spawn(move || {
            // The sum is over the samples as FLAC has them, each in as few bytes as its depth needs.
            let (mut md5, mut packed) = (Md5::default(), Vec::new());
            for frame in next {
                match bits.div_ceil(8) {
                    1 => pack::<1>(&frame, &mut packed),
                    2 => pack::<2>(&frame, &mut packed),
                    _ => pack::<3>(&frame, &mut packed),
                }
                md5.update(&packed);
            }
            md5.finish()
        });
        Self { frames, thread }
    }

    fn add(&self, frame: Vec<Vec<i32>>) {
        self.frames
            .send(frame)
            .expect("the thread reads to the end");
    }

    fn finish(self) -> [u8; 16] {
        drop(self.frames);
        self.thread.join().expect("a sum does not panic")
    }
}

/// A frame's samples in turn, the lowest `N` bytes of each.
fn pack<const N: usize>(frame: &[Vec<i32>], packed: &mut Vec<u8>) {
    let channels = frame.len();
    packed.resize(frame.iter().map(Vec::len).sum::<usize>() * N, 0);
    for (c, channel) in frame.iter().enumerate() {
        let places = packed
            .as_chunks_mut::<N>()
            .0
            .iter_mut()
            .skip(c)
            .step_by(channels);
        for (place, sample) in places.zip(channel) {
            place.copy_from_slice(&sample.to_le_bytes()[..N]);
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    /// Decode 100,000 stereo samples of 16 bits, 400,000 bytes as WAV, on a disk with room for `free` bytes.
    fn with_room(names_length: bool, free: u64) -> Result<Decoded, Failure> {
        let folder = std::env::temp_dir().join(format!(
            "audio-tool-room-{}-{names_length}-{free}",
            std::process::id()
        ));
        std::fs::create_dir_all(&folder).unwrap();
        let (input, output) = (folder.join("in.flac"), folder.join("out.wav"));
        let mut flac =
            scriptorium_flac::encode_stereo(&vec![7; 200_000], 48_000, 16, 4_096).unwrap();
        if !names_length {
            flac[21] &= 0xF0;
            flac[22..26].fill(0);
        }
        std::fs::write(&input, flac).unwrap();
        let done = decode(&input, &output, |asked| {
            assert_eq!(asked, folder);
            Some(free)
        });
        let left = std::fs::read_dir(&folder).unwrap().count();
        assert_eq!(
            left,
            1 + usize::from(done.is_ok()),
            "nothing is left behind"
        );
        std::fs::remove_dir_all(&folder).unwrap();
        done
    }

    #[test]
    fn a_disk_without_room_for_the_whole_wav_is_said_before_it_is_full() {
        assert!(with_room(true, 400_000).is_ok());
        let Err(Failure::Output(says)) = with_room(true, 399_999) else {
            panic!("written without room");
        };
        assert_eq!(
            says,
            "There is not enough room on the disk for \"in.flac\": it needs 1 MB more, and 0 MB are free."
        );
        // Without a length in the header, room for the next piece is asked for.
        assert!(with_room(false, 65 << 20).is_ok());
        assert!(matches!(
            with_room(false, 60 << 20),
            Err(Failure::Output(_))
        ));
    }
}
