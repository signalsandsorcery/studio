//! The memory of four delays is taken when the program starts, so that making them while a song plays asks for no
//! more. A program in a browser shows this by its memory not growing; here an allocator that counts shows the same:
//! the most that was ever in use does not rise until a fifth delay is made.
//!
//! This file is a test program of its own, with one test: nothing else allocates beside it.

use sas_fx_rack::{fx_insert, fx_rack_new, fx_start, RESERVE};
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

static IN_USE: AtomicUsize = AtomicUsize::new(0);
static MOST: AtomicUsize = AtomicUsize::new(0);

struct Counting;

// The system's allocator, with a count of the bytes in use and of the most there ever were.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let now = IN_USE.fetch_add(layout.size(), Relaxed) + layout.size();
        MOST.fetch_max(now, Relaxed);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        IN_USE.fetch_sub(layout.size(), Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

/// One delay at 48 kHz: three seconds of sound for each side.
const DELAY: usize = 2 * 3 * 48_000 * 4;
/// Room for what is small beside a delay: a rack, the test's own lists.
const SMALL: usize = 256 * 1024;

fn a_delay() {
    let rack = fx_rack_new();
    assert!(rack != 0 && fx_insert(rack, 0, 0));
}

#[test]
fn the_first_delays_find_the_memory_that_the_start_took() {
    assert!(fx_start(48_000));
    let taken = MOST.load(Relaxed);
    assert!(
        taken >= RESERVE * DELAY,
        "the start took {taken} bytes, {RESERVE} delays are {}",
        RESERVE * DELAY
    );
    assert!(
        IN_USE.load(Relaxed) < DELAY,
        "and gave them back to the allocator: {} in use",
        IN_USE.load(Relaxed)
    );

    for n in 1..=RESERVE {
        a_delay();
        let most = MOST.load(Relaxed);
        assert!(
            most < taken + SMALL,
            "delay {n} asked for more: {most} over {taken}"
        );
    }
    a_delay();
    let most = MOST.load(Relaxed);
    assert!(
        most >= taken + DELAY - SMALL,
        "one delay more than was kept asks for its own: {most} over {taken}"
    );
}
