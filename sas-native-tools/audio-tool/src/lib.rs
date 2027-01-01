//! Clean-room Rust rewrite of the S&S audio tool (D-830), first slice: `ping`, `analyze`,
//! `detect-key` and `loudness`; second slice: `onset`, and streaming decode;
//! third slice: the chop family (`trim`, `trim-range`, `filter-sweep`, `tape-stop`, `echo`);
//! then `time-stretch`, `convert`, `master`, `vox` and the `process_audio` ops; then `decode`.
//!
//! Written only from the app's usage census (how `sas-app` calls the tool and which JSON fields it
//! reads), the app's own tests and mocks of the tool's output, and published algorithm
//! descriptions cited in each module. No source of the previous tool was read.

// Without the feature `tool` this is what the browser's loop engine (../loop-web) uses, and nothing else is built for it.
#[cfg(feature = "tool")]
pub mod audio;
#[cfg(feature = "tool")]
pub mod chop;
#[cfg(feature = "tool")]
pub mod cli;
#[cfg(feature = "tool")]
pub mod decode;
#[cfg(feature = "tool")]
pub mod free_space;
#[cfg(feature = "tool")]
pub mod key;
#[cfg(feature = "tool")]
pub mod loudness;
#[cfg(feature = "tool")]
pub mod master;
#[cfg(feature = "tool")]
pub mod md5;
pub mod mix;
#[cfg(feature = "tool")]
pub mod onset;
#[cfg(feature = "tool")]
pub mod process;
#[cfg(feature = "tool")]
pub mod resample;
#[cfg(feature = "tool")]
pub mod song_scenes;
pub mod spectrum;
pub mod stretch;
pub mod tempo;
#[cfg(feature = "tool")]
pub mod vox;
#[cfg(feature = "tool")]
pub mod wavout;
