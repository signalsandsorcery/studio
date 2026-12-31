#![cfg(windows)]
//! `sas.exe` in a folder laid out like Studio's, with a stand-in for Studio's program.
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

struct Studio(PathBuf);

impl Studio {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir()
            .join(format!("sas-command-{}-{name}", std::process::id()))
            .join("Stüdio & Söhne");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        let sas = Path::new(env!("CARGO_BIN_EXE_sas"));
        std::fs::copy(sas, root.join(r"bin\sas.exe")).unwrap();
        std::fs::copy(
            sas.with_file_name("examples").join("stand_in.exe"),
            root.join("Signals & Sorcery.exe"),
        )
        .unwrap();
        Self(root)
    }
    fn sas(&self) -> Command {
        Command::new(self.0.join(r"bin\sas.exe"))
    }
}

impl Drop for Studio {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
    }
}

fn text(output: &Output) -> String {
    String::from_utf8(output.stdout.clone()).unwrap()
}

fn runs(pid: &str) -> bool {
    let list = Command::new("tasklist")
        .args(["/nh", "/fo", "csv", "/fi", &format!("PID eq {pid}")])
        .output()
        .unwrap();
    String::from_utf8_lossy(&list.stdout).contains(&format!("\"{pid}\""))
}

fn ends(pid: &str) -> bool {
    let until = Instant::now() + Duration::from_secs(10);
    while runs(pid) {
        if Instant::now() > until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    true
}

#[test]
fn every_word_arrives_as_it_was_given() {
    let studio = Studio::new("words");
    let words = [
        "say",
        "half %OS% done",
        "x & exit 5",
        "a|b>c<d^e",
        "two\nlines",
        "",
        "a \"quoted\" one",
        r"ends with \",
        "Ünï 🎹",
        "  ",
    ];
    let output = studio.sas().args(words).output().unwrap();
    let script = studio.0.join(r"resources\app.asar\dist\cli\sas.js");
    assert_eq!(
        text(&output),
        format!("{}\n1\n{words:?}\n", script.display())
    );
    assert!(output.status.success());
}

#[test]
fn the_exit_code_and_the_three_streams_go_through() {
    let studio = Studio::new("streams");
    for code in [0, 1, 78, 300, -1_073_741_510] {
        assert_eq!(
            studio
                .sas()
                .args(["exit", &code.to_string()])
                .status()
                .unwrap()
                .code(),
            Some(code)
        );
    }
    let mut sas = studio
        .sas()
        .arg("echo")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    sas.stdin
        .take()
        .unwrap()
        .write_all("from the pipe".as_bytes())
        .unwrap();
    let output = sas.wait_with_output().unwrap();
    assert_eq!(
        (text(&output).as_str(), output.stderr.as_slice()),
        ("from the pipe", b"to the error output".as_slice())
    );
}

#[test]
fn ending_sas_ends_the_command_but_not_what_the_command_started() {
    let studio = Studio::new("end");
    let mut sas = studio
        .sas()
        .arg("start")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(sas.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let (command, started) = line.trim().split_once(' ').unwrap();
    std::thread::sleep(Duration::from_millis(300));
    sas.kill().unwrap();
    sas.wait().unwrap();
    let (ended, goes_on) = (ends(command), runs(started));
    Command::new("taskkill")
        .args(["/f", "/pid", started])
        .output()
        .unwrap();
    assert!(ends(started));
    assert!(ended, "the command goes on without sas");
    assert!(goes_on, "Studio ended with sas");
}

#[test]
fn alone_in_a_folder_it_says_what_is_missing() {
    let studio = Studio::new("alone");
    std::fs::remove_file(studio.0.join("Signals & Sorcery.exe")).unwrap();
    let output = studio.sas().arg("status").output().unwrap();
    assert_eq!(output.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&output.stderr).contains("Studio is not beside this program"));
}
