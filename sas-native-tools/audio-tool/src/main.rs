//! `sas-audio-tool` entry point. See [`sas_native_audio_tool::cli`] for the contract.

use std::io::Write;
use std::process::ExitCode;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match sas_native_audio_tool::cli::run(&args) {
        Ok(line) => {
            let mut out = std::io::stdout().lock();
            // A closed stdout leaves nothing to report to; the exit code still says success.
            let _ = writeln!(out, "{line}");
            let _ = out.flush();
            ExitCode::SUCCESS
        }
        Err(err) if err.on_stdout => {
            let mut out = std::io::stdout().lock();
            let _ = writeln!(out, "{}", err.to_json());
            let _ = out.flush();
            ExitCode::FAILURE
        }
        Err(err) => {
            let mut e = std::io::stderr().lock();
            let _ = writeln!(e, "{}", err.to_json());
            let _ = e.flush();
            ExitCode::FAILURE
        }
    }
}
