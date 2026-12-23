//! The tempo detection and the time stretch of `sas-audio-tool`, for the browser: the page hands over interleaved
//! float samples, so a loop is fitted to a scene by the same code on the desktop and on the web.
//!
//! The page asks for `samples` floats with [`loop_alloc`], writes them, calls [`loop_bpm`] or [`loop_stretch`], and gives
//! every block back with [`loop_free`]. A module instance serves one call at a time.
//!
//! [`loop_read`] is the engine's own reader of WAV and AIFF: a page gets the samples and the rate the desktop gets.

use std::sync::atomic::{AtomicUsize, Ordering};

use sas_native_audio_tool::{audio::mono_of, stretch, tempo};
use scriptorium_codec::decode;

static STRETCHED: AtomicUsize = AtomicUsize::new(0);
static READ_SAMPLES: AtomicUsize = AtomicUsize::new(0);
static READ_CHANNELS: AtomicUsize = AtomicUsize::new(0);
static READ_RATE: AtomicUsize = AtomicUsize::new(0);

/// Room for `samples` floats.
#[no_mangle]
pub extern "C" fn loop_alloc(samples: usize) -> *mut f32 {
    Box::into_raw(vec![0f32; samples].into_boxed_slice()).cast()
}

/// Gives back a block of [`loop_alloc`] or [`loop_stretch`].
///
/// # Safety
/// `block` came from this module with exactly `samples` floats and is not used again.
#[no_mangle]
pub unsafe extern "C" fn loop_free(block: *mut f32, samples: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
        block, samples,
    )));
}

/// The tempo of interleaved audio in beats per minute; 0 when there is none.
///
/// # Safety
/// `block` holds `samples` floats.
#[no_mangle]
pub unsafe extern "C" fn loop_bpm(
    block: *const f32,
    samples: usize,
    channels: usize,
    rate: u32,
) -> f64 {
    bpm(std::slice::from_raw_parts(block, samples), channels, rate)
}

/// Interleaved audio at `speed` times its tempo, pitch kept: a new block of [`loop_stretched_samples`] floats. Null
/// when the speed is outside what the stretch does.
///
/// # Safety
/// `block` holds `samples` floats.
#[no_mangle]
pub unsafe extern "C" fn loop_stretch(
    block: *const f32,
    samples: usize,
    channels: usize,
    rate: u32,
    speed: f64,
) -> *mut f32 {
    if channels == 0 || !(stretch::MIN_RATE..=stretch::MAX_RATE).contains(&speed) {
        return std::ptr::null_mut();
    }
    let input = std::slice::from_raw_parts(block, samples);
    let output = stretch::stretch(input, rate, channels, speed).into_boxed_slice();
    STRETCHED.store(output.len(), Ordering::Relaxed);
    Box::into_raw(output).cast()
}

/// How many floats the last [`loop_stretch`] gave.
#[no_mangle]
pub extern "C" fn loop_stretched_samples() -> usize {
    STRETCHED.load(Ordering::Relaxed)
}

/// The samples of a WAV, RF64 or AIFF file, interleaved, at most its first two channels, at the file's own rate: a new
/// block of [`loop_read_samples`] floats. Null when the file is not one of these, is damaged, holds no sound, or has a
/// rate that is not a whole number.
///
/// # Safety
/// `block` holds `bytes` bytes.
#[no_mangle]
pub unsafe extern "C" fn loop_read(block: *const f32, bytes: usize) -> *mut f32 {
    let Some((samples, channels, rate)) =
        read(std::slice::from_raw_parts(block.cast::<u8>(), bytes))
    else {
        return std::ptr::null_mut();
    };
    READ_SAMPLES.store(samples.len(), Ordering::Relaxed);
    READ_CHANNELS.store(channels, Ordering::Relaxed);
    READ_RATE.store(rate as usize, Ordering::Relaxed);
    Box::into_raw(samples.into_boxed_slice()).cast()
}

/// How many floats the last [`loop_read`] gave.
#[no_mangle]
pub extern "C" fn loop_read_samples() -> usize {
    READ_SAMPLES.load(Ordering::Relaxed)
}

/// The channels of the last [`loop_read`]'s block.
#[no_mangle]
pub extern "C" fn loop_read_channels() -> usize {
    READ_CHANNELS.load(Ordering::Relaxed)
}

/// The rate of the last [`loop_read`]'s file.
#[no_mangle]
pub extern "C" fn loop_read_rate() -> usize {
    READ_RATE.load(Ordering::Relaxed)
}

fn read(file: &[u8]) -> Option<(Vec<f32>, usize, u32)> {
    let sound = decode(file, 2).ok()?;
    let rate = sound.header.format.sample_rate;
    if sound.frames == 0 || rate.fract() != 0.0 || !(1.0..=1_536_000.0).contains(&rate) {
        return None;
    }
    let mut samples = vec![0.0; sound.samples.len()];
    for c in 0..sound.channels {
        for (i, &sample) in sound.channel(c).iter().enumerate() {
            samples[i * sound.channels + c] = sample;
        }
    }
    Some((samples, sound.channels, rate as u32))
}

fn bpm(input: &[f32], channels: usize, rate: u32) -> f64 {
    if channels == 0 || rate == 0 {
        return 0.0;
    }
    let mut envelope = tempo::OnsetEnvelope::new(rate);
    let mut frames = 0usize;
    for frame in input.chunks_exact(channels) {
        envelope.push(mono_of(frame));
        frames += 1;
    }
    let (values, frame_rate) = envelope.finish();
    tempo::estimate_bpm(&values, frame_rate, frames as f64 / f64::from(rate))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A stereo AIFF of 16-bit samples at 44,100 Hz.
    fn aiff(frames: &[[i16; 2]]) -> Vec<u8> {
        let sound: Vec<u8> = frames
            .iter()
            .flatten()
            .flat_map(|s| s.to_be_bytes())
            .collect();
        let mut common = Vec::from(2u16.to_be_bytes());
        common.extend((frames.len() as u32).to_be_bytes());
        common.extend(16u16.to_be_bytes());
        common.extend([0x40, 0x0e, 0xac, 0x44, 0, 0, 0, 0, 0, 0]);
        let mut body = Vec::from(*b"AIFFCOMM");
        body.extend((common.len() as u32).to_be_bytes());
        body.extend(common);
        body.extend(b"SSND");
        body.extend((8 + sound.len() as u32).to_be_bytes());
        body.extend([0; 8]);
        body.extend(sound);
        let mut file = Vec::from(*b"FORM");
        file.extend((body.len() as u32).to_be_bytes());
        file.extend(body);
        file
    }

    #[test]
    fn an_aiff_is_read_at_its_own_rate_and_a_cut_one_as_far_as_it_goes() {
        let file = aiff(&[[16384, -16384], [32767, -32768], [1, 0]]);
        let call = |file: &[u8]| unsafe {
            let floats = file.len().div_ceil(4);
            let block = loop_alloc(floats);
            std::slice::from_raw_parts_mut(block.cast::<u8>(), file.len()).copy_from_slice(file);
            let out = loop_read(block, file.len());
            loop_free(block, floats);
            if out.is_null() {
                return None;
            }
            let n = loop_read_samples();
            let samples = std::slice::from_raw_parts(out, n).to_vec();
            loop_free(out, n);
            Some((samples, loop_read_channels(), loop_read_rate()))
        };
        let step = 1.0 / 32768.0;
        let samples = vec![0.5, -0.5, 1.0 - step, -1.0, step, 0.0];
        assert_eq!(call(&file), Some((samples, 2, 44_100)));
        assert_eq!(call(&aiff(&[])), None);
        // Cut in its sound, it gives the whole frames before the cut, as on the desktop; before that, nothing.
        let sound = file.len() - 12;
        for cut in 0..file.len() {
            let got = call(&file[..cut]);
            let whole = cut.saturating_sub(sound) / 4;
            assert_eq!(
                got.map(|(s, _, _)| s.len() / 2),
                (whole > 0).then_some(whole),
                "cut at {cut}"
            );
        }
        assert_eq!(call(b"fLaC and more"), None);
    }

    #[test]
    fn a_click_track_keeps_its_tempo_and_stretches_to_another() {
        let rate = 48_000;
        let clicks: Vec<f32> = (0..rate as usize * 8)
            .flat_map(|frame| {
                let into = frame % 24_000; // 120 beats per minute
                let sample = if into < 480 {
                    (into as f32 * 0.3).sin()
                } else {
                    0.0
                };
                [sample, sample]
            })
            .collect();
        unsafe {
            let block = loop_alloc(clicks.len());
            std::slice::from_raw_parts_mut(block, clicks.len()).copy_from_slice(&clicks);
            assert!((loop_bpm(block, clicks.len(), 2, rate) - 120.0).abs() < 1.0);
            let out = loop_stretch(block, clicks.len(), 2, rate, 0.8);
            let samples = loop_stretched_samples();
            assert_eq!(samples, clicks.len() * 5 / 4);
            assert!((loop_bpm(out, samples, 2, rate) - 96.0).abs() < 1.0);
            assert_eq!(
                std::slice::from_raw_parts(out, samples),
                stretch::stretch(&clicks, rate, 2, 0.8)
            );
            loop_free(out, samples);
            assert!(loop_stretch(block, clicks.len(), 2, rate, 5.0).is_null());
            loop_free(block, clicks.len());
        }
    }
}
