//! The onsets of a file, for `onset` and for the downbeat of `trim`: [`cantrips::analysis::Rhythm`] on the mean of the
//! channels. The times are those of the attacks, with no offset: the app reads them as they are (`onset-audio.ts`).

use cantrips::analysis::{Onset, OnsetConfig, Rhythm};

/// How far an onset stands out, in standard deviations; reported in the reply's `threshold` field.
pub const THRESHOLD: f32 = 1.5;
/// Minimum spacing of two onsets in milliseconds; reported as `min_interval_ms`.
pub const MIN_INTERVAL_MS: f32 = 30.0;
/// The samples that are handed on at once.
const BLOCK: usize = 4096;

/// Takes one mono sample after the other.
pub struct Onsets {
    /// None at a rate that cannot be analysed (under 4 kHz): such a file has no onsets.
    rhythm: Option<Rhythm>,
    block: Vec<f32>,
}

impl Onsets {
    /// For audio at `rate` Hz.
    pub fn new(rate: u32) -> Self {
        Self {
            rhythm: Rhythm::new(rate, 1).ok(),
            block: Vec::with_capacity(BLOCK),
        }
    }

    /// Adds one mono sample.
    pub fn push(&mut self, s: f32) {
        self.block.push(s);
        if self.block.len() == BLOCK {
            self.hand_on();
        }
    }

    fn hand_on(&mut self) {
        if let Some(rhythm) = &mut self.rhythm {
            rhythm.process(&[&self.block]).expect("one channel");
        }
        self.block.clear();
    }

    /// The onsets, in order, with their places in samples from the start.
    pub fn finish(mut self) -> Vec<Onset> {
        self.hand_on();
        let config = OnsetConfig {
            threshold: THRESHOLD,
            spacing_ms: MIN_INTERVAL_MS,
        };
        self.rhythm
            .map_or_else(Vec::new, |rhythm| rhythm.finish().onsets(&config))
    }
}
