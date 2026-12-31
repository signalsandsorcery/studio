//! Cantrips' rack of effects behind plain functions, for the Web app's AudioWorklet.
//!
//! One program serves a whole song: every chain of effects, a track's or a panel's, is one rack here, named by a
//! number. All worklet nodes of an audio context share this program and its memory.
//!
//! Sound goes through two buffers, one for each side: write a block into them, call [`fx_process`], read it back.
//!
//! Nothing here asks the browser for memory while a song plays, as far as that can be helped: a delay needs 3 s of
//! sound for each side, and getting that from the browser can take longer than a block. So [`fx_start`] takes the
//! memory of [`RESERVE`] delays once and gives it back to this program's own allocator, where the next delays find
//! it. One delay more than that at a time asks the browser.

use cantrips::rack::{make, Kind, Rack};
use std::cell::RefCell;

/// More than one AudioWorklet block, which is 128 frames.
pub const MAX_FRAMES: usize = 1024;
/// Racks at one time: more than a long song has chains of effects, with every scene of it ready to play.
pub const MAX_RACKS: usize = 4096;
/// Delays whose memory is taken at the start: 1.15 MB each at 48 kHz.
pub const RESERVE: usize = 4;

struct Program {
    rate: u32,
    racks: Vec<Option<Box<Rack>>>,
    audio: [Vec<f32>; 2],
}

thread_local!(static PROGRAM: RefCell<Option<Program>> = const { RefCell::new(None) });

fn program<T>(f: impl FnOnce(&mut Program) -> T) -> Option<T> {
    PROGRAM.with_borrow_mut(|program| program.as_mut().map(f))
}

/// Rack `rack` of the program, numbered from 1.
fn rack<T>(rack: u32, f: impl FnOnce(&mut Rack, u32) -> T) -> Option<T> {
    program(|program| {
        let rate = program.rate;
        let place = (rack as usize).checked_sub(1)?;
        program
            .racks
            .get_mut(place)?
            .as_deref_mut()
            .map(|rack| f(rack, rate))
    })
    .flatten()
}

/// Effect number `kind`: 0 delay, 1 chorus, 2 filter, 3 drive, 4 tremolo, 5 equalizer, 6 compressor, 7 limiter,
/// 8 reverb, 9 duck. The duck listens to a second sound, which nothing here gives it: it then changes nothing.
fn kind(kind: u32) -> Option<Kind> {
    Kind::ALL.get(kind as usize).copied()
}

/// What was removed and has faded out is given back to the allocator.
fn tidy(rack: &mut Rack) {
    while let Some(effect) = rack.take_removed() {
        drop(effect);
    }
}

/// Starts the program for a sample rate in Hz, or starts it again: every rack is gone then. Returns false for a rate
/// that is not within 4000 to 768000 Hz.
#[no_mangle]
pub extern "C" fn fx_start(rate: u32) -> bool {
    if Rack::new(rate).is_err() {
        return false;
    }
    let mut racks = Vec::with_capacity(MAX_RACKS);
    racks.resize_with(MAX_RACKS, || None);
    let audio = [vec![0.0; MAX_FRAMES], vec![0.0; MAX_FRAMES]];
    PROGRAM.set(Some(Program { rate, racks, audio }));
    // The memory of some delays, taken now and given straight back: it stays with this program.
    let reserve: Vec<_> = (0..RESERVE).map(|_| make(Kind::Delay, rate)).collect();
    drop(std::hint::black_box(reserve));
    true
}

/// Where to write a side's block and read it back: 0 left, 1 right. Null before [`fx_start`].
#[no_mangle]
pub extern "C" fn fx_buffer(side: usize) -> *mut f32 {
    program(|program| program.audio.get_mut(side).map(|audio| audio.as_mut_ptr()))
        .flatten()
        .unwrap_or(std::ptr::null_mut())
}

/// A new, empty rack. Returns its number, or 0 if there is no program or no room.
#[no_mangle]
pub extern "C" fn fx_rack_new() -> u32 {
    program(|program| {
        let place = program.racks.iter().position(Option::is_none)?;
        program.racks[place] = Some(Box::new(Rack::new(program.rate).ok()?));
        Some(place as u32 + 1)
    })
    .flatten()
    .unwrap_or(0)
}

/// Takes a rack away, with its effects.
#[no_mangle]
pub extern "C" fn fx_rack_drop(rack: u32) {
    program(|program| {
        let place = (rack as usize).wrapping_sub(1);
        if let Some(held) = program.racks.get_mut(place) {
            *held = None;
        }
    });
}

/// How many effects a rack has, or 0 if there is no such rack.
#[no_mangle]
pub extern "C" fn fx_len(rack: u32) -> u32 {
    self::rack(rack, |rack, _| rack.len() as u32).unwrap_or(0)
}

/// Puts a new effect of a kind at place `at` of a rack, with its knobs where they start. It fades in. Returns false
/// if there is no such rack or kind, or if the rack is full.
#[no_mangle]
pub extern "C" fn fx_insert(rack: u32, at: u32, kind: u32) -> bool {
    self::rack(rack, |rack, rate| {
        tidy(rack);
        let Some(Ok(effect)) = self::kind(kind).map(|kind| make(kind, rate)) else {
            return false;
        };
        rack.insert(at as usize, effect).is_ok()
    })
    .unwrap_or(false)
}

/// Takes the effect at place `at` out. It fades out first.
#[no_mangle]
pub extern "C" fn fx_remove(rack: u32, at: u32) -> bool {
    self::rack(rack, |rack, _| rack.remove(at as usize)).unwrap_or(false)
}

/// Moves the effect at place `from` to place `to`.
#[no_mangle]
pub extern "C" fn fx_move(rack: u32, from: u32, to: u32) -> bool {
    self::rack(rack, |rack, _| rack.move_to(from as usize, to as usize)).unwrap_or(false)
}

/// Switches the effect at place `at` off (`true`) or on again, with a fade.
#[no_mangle]
pub extern "C" fn fx_bypass(rack: u32, at: u32, bypass: bool) -> bool {
    self::rack(rack, |rack, _| rack.set_bypass(at as usize, bypass)).unwrap_or(false)
}

/// Sets a knob of the effect at place `at`. A value outside the knob's range is brought into it.
#[no_mangle]
pub extern "C" fn fx_set(rack: u32, at: u32, knob: u32, value: f32) -> bool {
    self::rack(rack, |rack, _| rack.set(at as usize, knob as usize, value)).unwrap_or(false)
}

/// What a knob of the effect at place `at` is set to, or NaN if there is none.
#[no_mangle]
pub extern "C" fn fx_get(rack: u32, at: u32, knob: u32) -> f32 {
    self::rack(rack, |rack, _| rack.get(at as usize, knob as usize))
        .flatten()
        .unwrap_or(f32::NAN)
}

/// By how many frames a rack delays the sound: the sum over its effects, also those that are switched off. It changes
/// only when an effect is put in or taken out. 0 if there is no such rack.
#[no_mangle]
pub extern "C" fn fx_latency(rack: u32) -> u32 {
    self::rack(rack, |rack, _| rack.latency() as u32).unwrap_or(0)
}

/// Empties every effect of a rack, and lets every change that is on its way hold at once.
#[no_mangle]
pub extern "C" fn fx_reset(rack: u32) {
    self::rack(rack, |rack, _| {
        rack.reset();
        tidy(rack);
    });
}

/// Sends the first `frames` frames of the two buffers through a rack, in place. With no such rack the sound passes
/// as it is.
#[no_mangle]
pub extern "C" fn fx_process(rack: u32, frames: usize) {
    program(|program| {
        let place = (rack as usize).wrapping_sub(1);
        let Some(Some(rack)) = program.racks.get_mut(place) else {
            return;
        };
        let frames = frames.min(MAX_FRAMES);
        let [left, right] = &mut program.audio;
        // The two sides have one length.
        let _ = rack.process(&mut left[..frames], &mut right[..frames]);
        tidy(rack);
    });
}

/// How many knobs an effect of a kind has, or 0 if there is no such kind.
#[no_mangle]
pub extern "C" fn fx_knobs(kind: u32) -> u32 {
    self::kind(kind).map_or(0, |kind| kind.knobs().len() as u32)
}

/// One fact about a knob of a kind: 0 its lowest value, 1 its highest, 2 where it starts, 3 whether it takes whole
/// numbers only (1 or 0). NaN if there is no such kind, knob or fact. The page's table of knobs is tested against
/// this.
#[no_mangle]
pub extern "C" fn fx_knob(kind: u32, knob: u32, fact: u32) -> f32 {
    let knob = self::kind(kind).and_then(|kind| kind.knobs().get(knob as usize));
    match (knob, fact) {
        (Some(knob), 0) => knob.from,
        (Some(knob), 1) => knob.to,
        (Some(knob), 2) => knob.start,
        (Some(knob), 3) => f32::from(u8::from(knob.whole)),
        _ => f32::NAN,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One block of both sides through a rack.
    fn through(rack: u32, left: &[f32], right: &[f32]) -> (Vec<f32>, Vec<f32>) {
        let frames = left.len();
        program(|program| {
            program.audio[0][..frames].copy_from_slice(left);
            program.audio[1][..frames].copy_from_slice(right);
        });
        fx_process(rack, frames);
        program(|program| {
            (
                program.audio[0][..frames].to_vec(),
                program.audio[1][..frames].to_vec(),
            )
        })
        .unwrap()
    }

    #[test]
    fn nothing_works_before_the_start_and_a_wrong_rate_is_refused() {
        assert!(fx_buffer(0).is_null());
        assert_eq!((fx_rack_new(), fx_len(1)), (0, 0));
        assert!(!fx_insert(1, 0, 0) && !fx_set(1, 0, 0, 1.0));
        fx_process(1, 128);
        assert!(!fx_start(3_999) && !fx_start(768_001));
        assert!(fx_buffer(0).is_null());
        assert!(fx_start(48_000));
        assert!(!fx_buffer(0).is_null() && !fx_buffer(1).is_null() && fx_buffer(2).is_null());
    }

    #[test]
    fn a_rack_takes_effects_and_plays_them() {
        assert!(fx_start(48_000));
        let rack = fx_rack_new();
        assert_eq!(rack, 1);
        // Before the first block everything holds at once: a delay of 1 ms, one repeat, undamped, and it alone.
        assert!(fx_insert(rack, 0, 0));
        assert!([(0, 1.0), (1, 0.0), (2, 0.0), (3, 1.0)]
            .iter()
            .all(|(knob, value)| fx_set(rack, 0, *knob, *value)));
        assert_eq!((fx_len(rack), fx_get(rack, 0, 0)), (1, 1.0));
        let mut click = [0.0_f32; 128];
        click[0] = 1.0;
        let (left, right) = through(rack, &click, &click);
        assert_eq!(
            left.iter().position(|x| x.abs() > 1e-6),
            Some(48),
            "1 ms is 48 frames"
        );
        assert!(
            (left[48] - 1.0).abs() < 1e-3 && (right[48] - 1.0).abs() < 1e-3,
            "{} {}",
            left[48],
            right[48]
        );
        // Bypassed, moved, removed: each call says whether there was such a place.
        assert!(fx_insert(rack, 1, 4) && fx_move(rack, 1, 0) && fx_bypass(rack, 0, true));
        assert!(fx_remove(rack, 1) && !fx_remove(rack, 1) && !fx_move(rack, 0, 1));
        assert_eq!(fx_len(rack), 1);
        assert!(!fx_insert(rack, 0, 10), "there are ten kinds");
        assert!(fx_get(rack, 0, 9).is_nan() && fx_get(rack, 3, 0).is_nan());
        fx_reset(rack);
        let (left, _) = through(rack, &click, &click);
        assert_eq!(
            left, click,
            "a tremolo that is switched off lets the sound pass"
        );
    }

    #[test]
    fn there_is_no_rack_nought_and_a_block_is_never_longer_than_the_buffers() {
        assert!(fx_start(48_000));
        let rack = fx_rack_new();
        assert!(fx_insert(rack, 0, 0));
        // Rack 0 means "none" to the page: it is not the first rack by another name.
        assert_eq!((rack, fx_len(0)), (1, 0));
        assert!(!fx_insert(0, 0, 0) && !fx_set(0, 0, 0, 1.0) && fx_get(0, 0, 0).is_nan());
        // Asked for more frames than the buffers hold, it takes what they hold.
        fx_process(rack, MAX_FRAMES + 1);
        fx_process(rack, usize::MAX);
    }

    #[test]
    fn an_effect_moves_from_the_first_place_named_to_the_second() {
        assert!(fx_start(48_000));
        let rack = fx_rack_new();
        // Delay, chorus, filter: the first knob of each starts at 375 ms, at 0.8 Hz and at 0.
        assert!((0..3).all(|n| fx_insert(rack, n, n)));
        assert!(fx_move(rack, 0, 2));
        assert_eq!([0, 1, 2].map(|at| fx_get(rack, at, 0)), [0.8, 0.0, 375.0]);
    }

    #[test]
    fn racks_are_numbered_from_one_and_a_number_is_free_again_after_a_drop() {
        assert!(fx_start(44_100));
        let all: Vec<u32> = (0..MAX_RACKS).map(|_| fx_rack_new()).collect();
        assert_eq!((all[0], all[MAX_RACKS - 1]), (1, MAX_RACKS as u32));
        assert_eq!(fx_rack_new(), 0, "no room");
        fx_rack_drop(7);
        fx_rack_drop(0);
        fx_rack_drop(9_999);
        assert!(!fx_insert(7, 0, 1));
        assert_eq!(fx_rack_new(), 7);
        // With no such rack the sound passes as it is.
        let ramp: Vec<f32> = (0..64).map(|n| n as f32 / 64.0).collect();
        fx_rack_drop(3);
        assert_eq!(through(3, &ramp, &ramp).0, ramp);
        // A sixteen-effect rack takes no seventeenth.
        assert!((0..16).all(|n| fx_insert(1, n, n % 5)));
        assert!(!fx_insert(1, 0, 1));
        // Starting again takes every rack away.
        assert!(fx_start(48_000));
        assert_eq!((fx_len(1), fx_rack_new()), (0, 1));
    }

    #[test]
    fn a_rack_is_as_late_as_its_limiters_also_while_they_are_off() {
        assert!(fx_start(44_100));
        let rack = fx_rack_new();
        assert!(fx_insert(rack, 0, 0) && fx_insert(rack, 1, 6));
        assert_eq!((fx_latency(rack), fx_latency(rack + 1)), (0, 0));
        assert!(fx_insert(rack, 2, 7));
        assert_eq!(fx_latency(rack), 221, "5 ms, a whole frame up");
        assert!(fx_bypass(rack, 2, true));
        assert_eq!(fx_latency(rack), 221);
        // And that is where a click comes out.
        let mut click = [0.0_f32; 512];
        click[0] = 0.5;
        fx_bypass(rack, 0, true);
        fx_reset(rack);
        let (left, _) = through(rack, &click, &click);
        assert_eq!(left.iter().position(|x| x.abs() > 1e-3), Some(221));
    }

    #[test]
    fn the_knobs_of_each_kind_can_be_asked_for() {
        assert_eq!(
            [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(|kind| fx_knobs(kind)),
            [5, 4, 5, 4, 4, 7, 6, 2, 2, 3, 0]
        );
        // The delay's time: 1 to 3,000 ms, 375 at first, any number.
        assert_eq!(
            [0, 1, 2, 3].map(|fact| fx_knob(0, 0, fact)),
            [1.0, 3_000.0, 375.0, 0.0]
        );
        // Its ping-pong is a choice of two.
        assert_eq!(
            [0, 1, 2, 3].map(|fact| fx_knob(0, 4, fact)),
            [0.0, 1.0, 0.0, 1.0]
        );
        assert!(
            fx_knob(0, 5, 0).is_nan() && fx_knob(10, 0, 0).is_nan() && fx_knob(0, 0, 4).is_nan()
        );
    }
}
