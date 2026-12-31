//! The `sas` command on Windows as a program. It lies in Studio's `bin` folder beside `sas.cmd` and does the same, but cmd
//! does not stand in between: cmd fills in `%NAME%`, cuts a text at a line break, and runs what follows an `&`.
//!
//! The words are handed on as one untouched piece of text, never taken apart and put together again.

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    windows::main()
}

#[cfg(not(windows))]
fn main() {
    eprintln!("sas: this program is for Windows only.");
    std::process::exit(1);
}

#[cfg(windows)]
mod windows {
    use std::ffi::{c_void, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, ExitCode};

    pub fn main() -> ExitCode {
        let Some(studio) = studio() else {
            eprintln!("sas: Studio is not beside this program. It belongs in the bin folder of Studio's own folder.");
            return ExitCode::from(1);
        };
        // Ctrl+C is for the command, which ends as it likes; this program waits for it.
        // SAFETY: `keep_waiting` has the signature that Windows asks for, and lives as long as the program.
        unsafe { SetConsoleCtrlHandler(Some(keep_waiting), 1) };
        let job = Job::new();
        let child = Command::new(studio.join("Signals & Sorcery.exe"))
            .arg(studio.join(r"resources\app.asar\dist\cli\sas.js"))
            .raw_arg(words_as_given())
            .env("ELECTRON_RUN_AS_NODE", "1")
            .spawn();
        let mut child = match child {
            Ok(child) => child,
            Err(why) => {
                eprintln!("sas: Studio's program could not be started: {why}");
                return ExitCode::from(1);
            }
        };
        if let Some(job) = &job {
            job.hold(&child);
        }
        match child.wait() {
            // The whole number, which an `ExitCode` cannot carry.
            Ok(status) => std::process::exit(status.code().unwrap_or(1)),
            Err(why) => {
                eprintln!("sas: {why}");
                ExitCode::from(1)
            }
        }
    }

    /// Studio's folder: above this program's, or above the one that a link to it points to.
    fn studio() -> Option<PathBuf> {
        let me = std::env::current_exe().ok()?;
        let real = std::fs::canonicalize(&me).ok().map(plain);
        [Some(me), real].into_iter().flatten().find_map(|exe| {
            let folder = exe.parent()?.parent()?;
            folder
                .join("Signals & Sorcery.exe")
                .is_file()
                .then(|| folder.to_path_buf())
        })
    }

    /// `\\?\C:\x` as `C:\x`, and `\\?\UNC\server\x` as `\\server\x`: not every program takes the long form.
    fn plain(path: PathBuf) -> PathBuf {
        let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        let starts = |with: &str| wide.starts_with(&with.encode_utf16().collect::<Vec<_>>());
        if starts(r"\\?\UNC\") {
            let mut short: Vec<u16> = r"\\".encode_utf16().collect();
            short.extend(&wide[8..]);
            return OsString::from_wide(&short).into();
        }
        if starts(r"\\?\") {
            return Path::new(&OsString::from_wide(&wide[4..])).to_path_buf();
        }
        path
    }

    /// Everything after this program's own name, as the caller wrote it.
    fn words_as_given() -> OsString {
        // SAFETY: Windows gives a text that ends with a zero and stays as it is while the program runs.
        let line = unsafe {
            let start = GetCommandLineW();
            let length = (0..).take_while(|&at| *start.add(at) != 0).count();
            std::slice::from_raw_parts(start, length)
        };
        OsString::from_wide(after_the_name(line))
    }

    /// The name ends at its closing quote, or at the first space or tab outside quotes. Nothing escapes a quote in it.
    fn after_the_name(line: &[u16]) -> &[u16] {
        let blank = |unit: &u16| *unit == u16::from(b' ') || *unit == u16::from(b'\t');
        let mut quoted = false;
        let end = line.iter().position(|unit| {
            quoted ^= *unit == u16::from(b'"');
            !quoted && blank(unit)
        });
        let rest = &line[end.unwrap_or(line.len())..];
        &rest[rest.iter().take_while(|unit| blank(unit)).count()..]
    }

    /// Ends the command when this program is ended. What the command itself starts is not in it: Studio goes on.
    struct Job(*mut c_void);

    impl Job {
        fn new() -> Option<Self> {
            const KILL_ON_JOB_CLOSE: u32 = 0x2000;
            const SILENT_BREAKAWAY_OK: u32 = 0x1000;
            const EXTENDED_LIMITS: i32 = 9;
            let mut limits = ExtendedLimits::default();
            limits.basic.flags = KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK;
            // SAFETY: no name and no rights are given, which is allowed; `limits` is the structure of class 9, with its size.
            unsafe {
                let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if job.is_null() {
                    return None;
                }
                let size = std::mem::size_of::<ExtendedLimits>() as u32;
                let set =
                    SetInformationJobObject(job, EXTENDED_LIMITS, (&raw const limits).cast(), size);
                // Never closed by hand: Windows does it when this program ends, however it ends.
                (set != 0).then_some(Self(job))
            }
        }

        fn hold(&self, child: &std::process::Child) {
            // SAFETY: both handles are open. If Windows refuses, the command runs all the same, only not tied to us.
            unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle().cast()) };
        }
    }

    extern "system" fn keep_waiting(event: u32) -> i32 {
        const CTRL_C: u32 = 0;
        const CTRL_BREAK: u32 = 1;
        i32::from(matches!(event, CTRL_C | CTRL_BREAK))
    }

    #[repr(C)]
    #[derive(Default)]
    struct BasicLimits {
        process_time: i64,
        job_time: i64,
        flags: u32,
        smallest_set: usize,
        largest_set: usize,
        processes: u32,
        affinity: usize,
        priority: u32,
        scheduling: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimits {
        basic: BasicLimits,
        io_counters: [u64; 6],
        process_memory: usize,
        job_memory: usize,
        peak_process_memory: usize,
        peak_job_memory: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCommandLineW() -> *const u16;
        fn SetConsoleCtrlHandler(handler: Option<extern "system" fn(u32) -> i32>, add: i32) -> i32;
        fn CreateJobObjectW(rights: *const c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            class: i32,
            limits: *const c_void,
            size: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn the_words_start_after_the_name_however_it_is_quoted() {
            for (line, words) in [
                ("sas", ""),
                ("sas ", ""),
                ("sas status", "status"),
                (r#""C:\a b\sas.exe"  say "x  y" "#, r#"say "x  y" "#),
                (r#"C:\"a b"\sas.exe say"#, "say"),
                ("sas\t--json -", "--json -"),
            ] {
                let line: Vec<u16> = line.encode_utf16().collect();
                assert_eq!(String::from_utf16(after_the_name(&line)).unwrap(), words);
            }
        }

        #[test]
        fn a_long_path_is_written_the_plain_way() {
            assert_eq!(plain(r"\\?\C:\a\b".into()), PathBuf::from(r"C:\a\b"));
            assert_eq!(
                plain(r"\\?\UNC\server\share\b".into()),
                PathBuf::from(r"\\server\share\b")
            );
            assert_eq!(plain(r"C:\a".into()), PathBuf::from(r"C:\a"));
        }
    }
}
