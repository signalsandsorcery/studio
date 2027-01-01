//! What a song's scenes are like, for a Runepact 1.0 work: [`runepact_mir`] over one file that holds them one after the other.
//! One scene is held at a time.

use std::path::Path;

use runepact_mir::{axes, measure, ExpressionAxes, Measured, OccupancyWindows, Scene};

use crate::audio::{self, DecodeError};

/// The ticks in a quarter note, as Studio writes its songs.
pub const TICKS_PER_QUARTER: u32 = 960;

/// One scene's part of the file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Part {
    pub frames: usize,
    pub ticks: u64,
}

struct Reading<'a> {
    rate: u32,
    milli_bpm: u32,
    left: std::slice::Iter<'a, Part>,
    now: Option<&'a Part>,
    sound: Vec<f32>,
    done: Vec<Measured>,
    trouble: Option<String>,
}

impl Reading<'_> {
    fn push(&mut self, frame: &[f32]) {
        if self.trouble.is_some() {
            return;
        }
        let Some(part) = self.now else {
            self.trouble = Some("The file is longer than its scenes".into());
            return;
        };
        // A mono file is the same on both sides; of more channels the first two count.
        self.sound.extend([frame[0], frame[frame.len().min(2) - 1]]);
        if self.sound.len() < 2 * part.frames {
            return;
        }
        let measured = measure(&Scene {
            mix: &self.sound,
            sample_rate_hz: self.rate,
            milli_bpm: self.milli_bpm,
            ticks_per_quarter: TICKS_PER_QUARTER,
            length_ticks: part.ticks,
            ..Scene::default()
        });
        match measured {
            Ok(measured) => self.done.push(measured),
            Err(e) => self.trouble = Some(format!("Scene {}: {e}", self.done.len() + 1)),
        }
        self.sound.clear();
        self.now = self.left.next();
    }
}

/// The axes and the occupied ticks of each part of the file, in its order.
pub fn of_file(
    path: &Path,
    milli_bpm: u32,
    parts: &[Part],
) -> Result<Vec<(ExpressionAxes, OccupancyWindows)>, DecodeError> {
    let (read, _) = audio::decode(
        path,
        |rate, _| {
            let mut left = parts.iter();
            Reading {
                rate,
                milli_bpm,
                now: left.next(),
                left,
                sound: Vec::new(),
                done: Vec::new(),
                trouble: None,
            }
        },
        Reading::push,
    )?;
    if let Some(trouble) = read.trouble {
        return Err(DecodeError(trouble));
    }
    if read.now.is_some() {
        return Err(DecodeError("The file is shorter than its scenes".into()));
    }
    let axes = axes(&read.done);
    Ok(axes
        .into_iter()
        .zip(read.done.into_iter().map(|scene| scene.occupancy))
        .collect())
}
