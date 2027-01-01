//! The key of a file, for `detect-key`: [`cantrips::analysis::KeyFinder`] on the mean of the channels.
//!
//! The app takes a confidence under about 0.4 as unknown. Silence is C major with confidence 0.

use cantrips::analysis::{Key, KeyFinder, Mode};

/// The samples that are handed on at once.
const BLOCK: usize = 4096;
const SILENCE: Key = Key {
    tonic: 0,
    mode: Mode::Major,
    confidence: 0.0,
};

/// Takes one mono sample after the other.
pub struct KeyOf {
    /// None at a rate that cannot be analysed (under 4 kHz): such a file is taken as silence.
    finder: Option<KeyFinder>,
    block: Vec<f32>,
}

impl KeyOf {
    /// For audio at `rate` Hz.
    pub fn new(rate: u32) -> Self {
        Self {
            finder: KeyFinder::new(rate, 1).ok(),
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
        if let Some(finder) = &mut self.finder {
            finder.process(&[&self.block]).expect("one channel");
        }
        self.block.clear();
    }

    /// The key that fits best.
    pub fn finish(mut self) -> Key {
        self.hand_on();
        self.finder.and_then(KeyFinder::finish).unwrap_or(SILENCE)
    }
}

/// "major" or "minor", as the reply says it.
pub fn mode_name(mode: Mode) -> &'static str {
    match mode {
        Mode::Major => "major",
        Mode::Minor => "minor",
    }
}
