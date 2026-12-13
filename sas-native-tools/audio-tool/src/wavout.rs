//! Streaming WAV output for the commands that write audio while they decode.
//!
//! [`WavSink`] is fed from inside [`crate::audio::decode`]'s frame callback, which cannot
//! return an error, so the first write failure is kept and reported by [`WavSink::finish`];
//! later writes are skipped. A failed or abandoned output is removed with [`discard`].
//! [`FloatWavSink`] writes 32-bit float; `WavSink<i32>` writes integer PCM (`master`'s 16 and
//! 24 bit deliveries).

use std::fs::File;
use std::io::BufWriter;
use std::marker::PhantomData;
use std::path::{Path, PathBuf};

/// A WAV being written frame by frame, samples of type `S`.
pub struct WavSink<S> {
    path: PathBuf,
    writer: Option<hound::WavWriter<BufWriter<File>>>,
    err: Option<String>,
    channels: usize,
    samples: usize,
    _sample: PhantomData<S>,
}

/// A 32-bit float WAV sink.
pub type FloatWavSink = WavSink<f32>;

impl WavSink<f32> {
    /// Create `path` (truncating it) as 32-bit float, `channels` channels at `sample_rate`.
    pub fn create(path: &Path, sample_rate: u32, channels: usize) -> Self {
        Self::with_format(path, sample_rate, channels, 32, hound::SampleFormat::Float)
    }
}

impl WavSink<i32> {
    /// Create `path` (truncating it) as integer PCM of `bits` bits (8-32); samples are written
    /// as integer codes that must fit those bits.
    pub fn create_pcm(path: &Path, sample_rate: u32, channels: usize, bits: u16) -> Self {
        Self::with_format(path, sample_rate, channels, bits, hound::SampleFormat::Int)
    }
}

impl<S: hound::Sample + Copy> WavSink<S> {
    fn with_format(
        path: &Path,
        sample_rate: u32,
        channels: usize,
        bits_per_sample: u16,
        sample_format: hound::SampleFormat,
    ) -> Self {
        let mut sink = Self {
            path: path.to_path_buf(),
            writer: None,
            err: None,
            channels,
            samples: 0,
            _sample: PhantomData,
        };
        let spec = u16::try_from(channels)
            .map_err(|_| "too many channels".to_string())
            .map(|channels| hound::WavSpec {
                channels,
                sample_rate,
                bits_per_sample,
                sample_format,
            });
        match spec.and_then(|s| hound::WavWriter::create(path, s).map_err(|e| e.to_string())) {
            Ok(w) => sink.writer = Some(w),
            Err(e) => sink.fail(e),
        }
        sink
    }

    fn fail(&mut self, e: String) {
        if self.err.is_none() {
            self.err = Some(format!("Could not write WAV {}: {e}", self.path.display()));
        }
        self.writer = None;
    }

    /// Append interleaved samples (whole frames).
    pub fn write(&mut self, samples: &[S]) {
        let Some(w) = self.writer.as_mut() else {
            return;
        };
        for s in samples {
            if let Err(e) = w.write_sample(*s) {
                self.fail(e.to_string());
                return;
            }
        }
        self.samples += samples.len();
    }

    /// Finish the header; the number of frames written, or the first error.
    pub fn finish(mut self) -> Result<usize, String> {
        if let Some(e) = self.err.take() {
            return Err(e);
        }
        let w = self
            .writer
            .take()
            .expect("a sink without an error has a writer");
        w.finalize()
            .map_err(|e| format!("Could not write WAV {}: {e}", self.path.display()))?;
        Ok(self.samples / self.channels.max(1))
    }
}

/// Remove a partial output after a failure (best effort: the failure itself is what is reported).
pub fn discard(path: &Path) {
    let _ = std::fs::remove_file(path);
}
