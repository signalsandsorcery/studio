//! Streaming WAV and AIFF decoding.
//!
//! The decode set follows the callers (sas-app-mgmt #557 ruling 4): WAV, and AIFF / AIFF-C,
//! because the app's sample import, scan and drum-kit paths accept `.aif` / `.aiff` files and
//! hand them to `analyze` / `detect-key` / `loudness` (`core-project-samples.ts`
//! `PROJECT_SAMPLE_FORMATS`, `sample-scan-tools.ts` `DEFAULT_EXTENSIONS`). Any other container
//! (mp3, flac, ogg, m4a) is refused with the `AUDIO_FILE_ERROR` error, which every caller
//! already handles as a per-file failure.
//!
//! AIFF follows Apple's "Audio Interchange File Format AIFF 1.3" (1989) and the AIFF-C draft
//! (1991): big-endian chunks in a `FORM` container; `COMM` gives the channel count, frame count,
//! sample size and the rate as an IEEE 754 80-bit extended float; `SSND` holds the interleaved
//! frames after an offset. Integer samples are two's complement, big endian, left-justified in
//! `ceil(bits / 8)` bytes. AIFF-C compression types read here: `NONE` / `twos` (as AIFF),
//! `sowt` (little-endian integer), `fl32` / `FL32` and `fl64` / `FL64` (IEEE float, big endian);
//! any other type is refused.
//!
//! No command holds the decoded file: [`decode`] hands each frame to a sink as it is read, and
//! every analysis consumes it block by block (loudness and true peak directly, tempo and onsets
//! through a mono onset envelope, key through an accumulated chroma). Peak memory is therefore
//! independent of the file's length apart from the small per-frame results (envelope, block
//! powers).

use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;

/// What the WAV header and the decode say about a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Info {
    pub sample_rate: u32,
    pub channels: usize,
    /// Number of frames (samples per channel) actually decoded.
    pub frames: usize,
}

impl Info {
    /// Duration in seconds.
    pub fn duration_seconds(&self) -> f64 {
        self.frames as f64 / f64::from(self.sample_rate)
    }
}

/// Why a file could not be decoded. The message is shown to the user by the app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodeError(pub String);

/// The mono mixdown of one frame: the mean of its channels, summed in channel order.
#[inline]
pub fn mono_of(frame: &[f32]) -> f32 {
    let mut m = 0.0f32;
    for s in frame {
        m += *s;
    }
    m / frame.len().max(1) as f32
}

/// What a file's header says about its samples (for reports that echo the input format).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    pub sample_rate: u32,
    pub channels: usize,
    pub bits_per_sample: u32,
    /// IEEE float samples (else integer PCM).
    pub float: bool,
}

fn not_found(path: &Path) -> Option<DecodeError> {
    (!path.is_file()).then(|| DecodeError(format!("Input file not found: {}", path.display())))
}

/// True when the file starts like an AIFF / AIFF-C container (`FORM` .. `AIFF` | `AIFC`).
fn is_aiff(path: &Path) -> bool {
    let mut magic = [0u8; 12];
    File::open(path)
        .and_then(|mut f| f.read_exact(&mut magic))
        .is_ok()
        && &magic[..4] == b"FORM"
        && (&magic[8..] == b"AIFF" || &magic[8..] == b"AIFC")
}

/// The header of a WAV or AIFF file, without decoding its frames.
pub fn header(path: &Path) -> Result<Header, DecodeError> {
    if let Some(e) = not_found(path) {
        return Err(e);
    }
    if is_aiff(path) {
        let a = aiff::layout(path)?;
        return Ok(Header {
            sample_rate: a.sample_rate,
            channels: a.channels,
            bits_per_sample: a.bits,
            float: matches!(a.encoding, aiff::Encoding::FloatBe),
        });
    }
    let spec = hound::WavReader::open(path)
        .map(|r| r.spec())
        .map_err(|e| DecodeError(format!("Could not decode WAV {}: {e}", path.display())))?;
    usable(path, &spec)?;
    Ok(Header {
        sample_rate: spec.sample_rate,
        channels: usize::from(spec.channels),
        bits_per_sample: u32::from(spec.bits_per_sample),
        float: spec.sample_format == hound::SampleFormat::Float,
    })
}

/// The sample rates of a sound, Hz. A damaged header may name any number, and the work and the memory of a conversion
/// grow with the ratio of the rates: from 1 Hz to 48 kHz a small file becomes one that fills the disk.
const RATES: std::ops::RangeInclusive<f64> = 1_000.0..=1_536_000.0;

/// Refuse a WAV without channels, or at a rate no sound has.
fn usable(path: &Path, spec: &hound::WavSpec) -> Result<(), DecodeError> {
    if spec.channels == 0 || !RATES.contains(&f64::from(spec.sample_rate)) {
        return Err(DecodeError(format!(
            "Could not decode WAV {}: {} channels at {} Hz",
            path.display(),
            spec.channels,
            spec.sample_rate
        )));
    }
    Ok(())
}

/// Read a WAV file (integer PCM 8-32 bit or 32-bit float, any channel count) or an AIFF /
/// AIFF-C file (see the module notes) frame by frame.
///
/// `start` builds the consumer from the header's sample rate and channel count before any
/// frame; `frame` then gets each frame's samples (in [-1, 1] full scale, one per channel).
pub fn decode<T, S, F>(path: &Path, start: S, mut frame: F) -> Result<(T, Info), DecodeError>
where
    S: FnOnce(u32, usize) -> T,
    F: FnMut(&mut T, &[f32]),
{
    if let Some(e) = not_found(path) {
        return Err(e);
    }
    if is_aiff(path) {
        return aiff::decode(path, start, frame);
    }
    let fail =
        |e: hound::Error| DecodeError(format!("Could not decode WAV {}: {e}", path.display()));
    let mut reader = hound::WavReader::open(path).map_err(fail)?;
    let spec = reader.spec();
    usable(path, &spec)?;
    let nch = usize::from(spec.channels);
    let mut state = start(spec.sample_rate, nch);
    let mut buf = vec![0.0f32; nch];
    let mut filled = 0usize;
    let mut frames = 0usize;
    let mut push = |s: f32| {
        buf[filled] = s;
        filled += 1;
        if filled == nch {
            frame(&mut state, &buf);
            filled = 0;
            frames += 1;
        }
    };
    match spec.sample_format {
        // hound refuses float widths other than 32 and integer widths over 32 when reading.
        hound::SampleFormat::Float => {
            for s in reader.samples::<f32>() {
                push(s.map_err(fail)?);
            }
        }
        hound::SampleFormat::Int => {
            let scale = 1.0 / (1u64 << (spec.bits_per_sample - 1)) as f64;
            for s in reader.samples::<i32>() {
                push((f64::from(s.map_err(fail)?) * scale) as f32);
            }
        }
    }
    // A trailing partial frame is dropped, as a whole-frame reader would.
    Ok((
        state,
        Info {
            sample_rate: spec.sample_rate,
            channels: nch,
            frames,
        },
    ))
}

/// AIFF / AIFF-C reading (see the module notes for the format sources).
mod aiff {
    use super::*;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Encoding {
        IntBe,
        IntLe,
        FloatBe,
    }

    /// Where the frames are and how they are stored.
    #[derive(Debug, Clone, Copy)]
    pub struct Layout {
        pub sample_rate: u32,
        pub channels: usize,
        pub frames: u64,
        pub bits: u32,
        pub encoding: Encoding,
        /// Bytes per sample in the file.
        pub width: usize,
        /// File offset of the first frame.
        pub data_start: u64,
        /// Bytes of frame data available after `data_start`.
        pub data_len: u64,
    }

    fn bad(path: &Path, why: &str) -> DecodeError {
        DecodeError(format!("Could not decode AIFF {}: {why}", path.display()))
    }

    /// IEEE 754 80-bit extended (sign, 15-bit exponent, 64-bit mantissa with an explicit
    /// integer bit), big endian, as AIFF stores the sample rate.
    pub fn extended_to_f64(b: &[u8; 10]) -> f64 {
        let sign = if b[0] & 0x80 != 0 { -1.0 } else { 1.0 };
        let exp = i32::from(u16::from_be_bytes([b[0] & 0x7f, b[1]]));
        let mant = u64::from_be_bytes([b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9]]);
        if exp == 0 && mant == 0 {
            return 0.0;
        }
        if exp == 0x7fff {
            return f64::NAN;
        }
        sign * mant as f64 * 2f64.powi(exp - 16383 - 63)
    }

    /// Walk the chunks: COMM (format) and SSND (where the frames are), in either order.
    pub fn layout(path: &Path) -> Result<Layout, DecodeError> {
        let io = |e: std::io::Error| bad(path, &e.to_string());
        let mut f = File::open(path).map_err(io)?;
        let file_len = f.metadata().map_err(io)?.len();
        let mut head = [0u8; 12];
        f.read_exact(&mut head).map_err(io)?;
        let aifc = &head[8..] == b"AIFC";
        let mut comm: Option<(usize, u64, u32, f64, Encoding)> = None;
        let mut ssnd: Option<(u64, u64)> = None;
        let mut pos = 12u64;
        while pos + 8 <= file_len {
            f.seek(SeekFrom::Start(pos)).map_err(io)?;
            let mut ck = [0u8; 8];
            f.read_exact(&mut ck).map_err(io)?;
            let size = u64::from(u32::from_be_bytes([ck[4], ck[5], ck[6], ck[7]]));
            let body = pos + 8;
            match &ck[..4] {
                b"COMM" => {
                    if size < 18 {
                        return Err(bad(path, "COMM chunk too short"));
                    }
                    let mut c = [0u8; 22];
                    let want = if aifc && size >= 22 { 22 } else { 18 };
                    f.read_exact(&mut c[..want]).map_err(io)?;
                    let channels = usize::from(u16::from_be_bytes([c[0], c[1]]));
                    let frames = u64::from(u32::from_be_bytes([c[2], c[3], c[4], c[5]]));
                    let bits = u32::from(u16::from_be_bytes([c[6], c[7]]));
                    let mut ext = [0u8; 10];
                    ext.copy_from_slice(&c[8..18]);
                    let rate = extended_to_f64(&ext);
                    let encoding = if !aifc {
                        Encoding::IntBe
                    } else if want < 22 {
                        return Err(bad(path, "AIFF-C COMM chunk has no compression type"));
                    } else {
                        match &c[18..22] {
                            b"NONE" | b"twos" => Encoding::IntBe,
                            b"sowt" => Encoding::IntLe,
                            b"fl32" | b"FL32" | b"fl64" | b"FL64" => Encoding::FloatBe,
                            other => {
                                return Err(bad(
                                    path,
                                    &format!(
                                        "unsupported AIFF-C compression '{}'",
                                        String::from_utf8_lossy(other)
                                    ),
                                ))
                            }
                        }
                    };
                    comm = Some((channels, frames, bits, rate, encoding));
                }
                b"SSND" => {
                    if size < 8 {
                        return Err(bad(path, "SSND chunk too short"));
                    }
                    let mut o = [0u8; 4];
                    f.read_exact(&mut o).map_err(io)?;
                    let offset = u64::from(u32::from_be_bytes(o));
                    let start = body + 8 + offset;
                    let end = (body + size).min(file_len);
                    ssnd = Some((start, end.saturating_sub(start)));
                }
                _ => {}
            }
            // Chunks are padded to an even length.
            pos = body + size + (size & 1);
        }
        let (channels, frames, bits, rate, encoding) =
            comm.ok_or_else(|| bad(path, "no COMM chunk"))?;
        let (data_start, data_len) = ssnd.unwrap_or((0, 0));
        if channels == 0 {
            return Err(bad(path, "zero channels"));
        }
        // Not a number is in no range.
        if !RATES.contains(&rate) {
            return Err(bad(path, "invalid sample rate"));
        }
        let (bits, width) = match encoding {
            Encoding::FloatBe if bits == 64 => (64, 8),
            Encoding::FloatBe => (32, 4),
            _ if (1..=32).contains(&bits) => (bits, bits.div_ceil(8) as usize),
            _ => return Err(bad(path, &format!("unsupported sample size {bits}"))),
        };
        Ok(Layout {
            sample_rate: rate.round() as u32,
            channels,
            frames,
            bits,
            encoding,
            width,
            data_start,
            data_len,
        })
    }

    /// One sample from its `width` bytes, in [-1, 1].
    #[inline]
    fn sample(b: &[u8], l: &Layout) -> f32 {
        match (l.encoding, l.width) {
            (Encoding::FloatBe, 8) => {
                let mut a = [0u8; 8];
                a.copy_from_slice(b);
                f64::from_be_bytes(a) as f32
            }
            (Encoding::FloatBe, _) => f32::from_be_bytes([b[0], b[1], b[2], b[3]]),
            (enc, w) => {
                // Left-justified two's complement: place the bytes at the top of an i32, so the
                // container's full scale is 2^31 whatever the declared sample size.
                let mut v: u32 = 0;
                for k in 0..w {
                    let byte = if enc == Encoding::IntLe {
                        b[w - 1 - k]
                    } else {
                        b[k]
                    };
                    v |= u32::from(byte) << (24 - 8 * k);
                }
                (f64::from(v as i32) / 2_147_483_648.0) as f32
            }
        }
    }

    pub fn decode<T, S, F>(path: &Path, start: S, mut frame: F) -> Result<(T, Info), DecodeError>
    where
        S: FnOnce(u32, usize) -> T,
        F: FnMut(&mut T, &[f32]),
    {
        let l = layout(path)?;
        let io = |e: std::io::Error| bad(path, &e.to_string());
        let mut state = start(l.sample_rate, l.channels);
        let frame_bytes = l.width * l.channels;
        // Decode the frames COMM declares, or as many whole frames as SSND holds if fewer.
        let total = l.frames.min(l.data_len / frame_bytes as u64) as usize;
        let mut f = File::open(path).map_err(io)?;
        f.seek(SeekFrom::Start(l.data_start)).map_err(io)?;
        let mut r = BufReader::with_capacity(1 << 16, f);
        let mut raw = vec![0u8; frame_bytes];
        let mut buf = vec![0.0f32; l.channels];
        for _ in 0..total {
            r.read_exact(&mut raw).map_err(io)?;
            for (c, s) in buf.iter_mut().enumerate() {
                *s = sample(&raw[c * l.width..(c + 1) * l.width], &l);
            }
            frame(&mut state, &buf);
        }
        Ok((
            state,
            Info {
                sample_rate: l.sample_rate,
                channels: l.channels,
                frames: total,
            },
        ))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn extended_rates() {
            // 44100 = 0xAC44 * 2^0: exponent 16383 + 15, mantissa 0xAC44 << 48.
            let r44 = [0x40, 0x0E, 0xAC, 0x44, 0, 0, 0, 0, 0, 0];
            assert_eq!(extended_to_f64(&r44), 44_100.0);
            let r48 = [0x40, 0x0E, 0xBB, 0x80, 0, 0, 0, 0, 0, 0];
            assert_eq!(extended_to_f64(&r48), 48_000.0);
            assert_eq!(extended_to_f64(&[0; 10]), 0.0);
        }

        #[test]
        fn left_justified_samples() {
            let l = Layout {
                sample_rate: 1,
                channels: 1,
                frames: 1,
                bits: 12,
                encoding: Encoding::IntBe,
                width: 2,
                data_start: 0,
                data_len: 0,
            };
            // A 12-bit sample of -2048 (full scale negative), left-justified: 0x8000.
            assert_eq!(sample(&[0x80, 0x00], &l), -1.0);
            assert_eq!(sample(&[0x40, 0x00], &l), 0.5);
            let le = Layout {
                encoding: Encoding::IntLe,
                ..l
            };
            assert_eq!(sample(&[0x00, 0x40], &le), 0.5);
        }
    }
}
