//! The tempo detection and the time stretch of `sas-audio-tool`, for the browser: the page hands over interleaved
//! float samples, so a loop is fitted to a scene by the same code on the desktop and on the web.
//!
//! The page asks for `samples` floats with [`loop_alloc`], writes them, calls [`loop_bpm`] or [`loop_stretch`], and gives
//! every block back with [`loop_free`]. A module instance serves one call at a time.

use std::sync::atomic::{AtomicUsize, Ordering};

use sas_native_audio_tool::{audio::mono_of, stretch, tempo};

static STRETCHED: AtomicUsize = AtomicUsize::new(0);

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
