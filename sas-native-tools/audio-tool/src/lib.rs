//! Clean-room Rust rewrite of the S&S audio tool (D-830), first slice: `ping`, `analyze`,
//! `detect-key` and `loudness`; second slice: `onset`, and streaming decode;
//! third slice: the chop family (`trim`, `trim-range`, `filter-sweep`, `tape-stop`, `echo`);
//! then `time-stretch`, `convert`, `master`, `vox` and the `process_audio` ops; then `decode`.
//!
//! Written only from the app's usage census (how `sas-app` calls the tool and which JSON fields it
//! reads), the app's own tests and mocks of the tool's output, and published algorithm
//! descriptions cited in each module. No source of the previous tool was read.

pub mod audio;
pub mod chop;
pub mod cli;
pub mod decode;
pub mod free_space;
pub mod key;
pub mod loudness;
pub mod master;
pub mod md5;
pub mod onset;
pub mod process;
pub mod resample;
pub mod spectrum;
pub mod stretch;
pub mod tempo;
pub mod vox;
pub mod wavout;
