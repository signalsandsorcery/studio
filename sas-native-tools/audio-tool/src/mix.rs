//! The mixdown that the analysis of a file and the time stretch share.

/// The mono mixdown of one frame: the mean of its channels, summed in channel order.
#[inline]
pub fn mono_of(frame: &[f32]) -> f32 {
    let mut m = 0.0f32;
    for s in frame {
        m += *s;
    }
    m / frame.len().max(1) as f32
}
