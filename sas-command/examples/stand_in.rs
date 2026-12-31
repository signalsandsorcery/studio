//! Stands in for Studio's program in the tests: it says what it was given, or does what its first word says.
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::time::Duration;

fn main() {
    let words: Vec<String> = std::env::args().skip(2).collect();
    match words.first().map(String::as_str) {
        Some("exit") => std::process::exit(words[1].parse().unwrap()),
        Some("echo") => {
            let mut text = String::new();
            std::io::stdin().read_to_string(&mut text).unwrap();
            print!("{text}");
            eprint!("to the error output");
        }
        Some("wait") => {
            println!("{}", std::process::id());
            std::io::stdout().flush().unwrap();
            std::thread::sleep(Duration::from_secs(30));
        }
        // Starts another that goes on, as `sas start` starts Studio, and then waits. It is not waited for.
        #[allow(clippy::zombie_processes)]
        Some("start") => {
            let me = std::env::current_exe().unwrap();
            let other = Command::new(me)
                .args(["-", "wait"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            println!("{} {}", std::process::id(), other.id());
            std::io::stdout().flush().unwrap();
            std::thread::sleep(Duration::from_secs(30));
        }
        _ => {
            println!("{}", std::env::args().nth(1).unwrap());
            println!(
                "{}",
                std::env::var("ELECTRON_RUN_AS_NODE").unwrap_or_default()
            );
            println!("{words:?}");
        }
    }
}
