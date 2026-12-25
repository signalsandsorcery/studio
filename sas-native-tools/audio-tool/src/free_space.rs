//! How much room a disk has: the standard library does not say.

use std::path::Path;

/// The bytes that this user can still write to the disk that holds `folder`. `None` if the system does not say.
#[cfg(windows)]
pub fn free(folder: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            folder: *const u16,
            free: *mut u64,
            all: *mut u64,
            rest: *mut u64,
        ) -> i32;
    }
    let name: Vec<u16> = folder.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    let none = std::ptr::null_mut();
    // SAFETY: `name` ends in a zero and `free` is a place for the answer; the other two may be null.
    let done = unsafe { GetDiskFreeSpaceExW(name.as_ptr(), &mut free, none, none) };
    (done != 0).then_some(free)
}

/// The bytes that this user can still write to the disk that holds `folder`. `None` if the system does not say.
#[cfg(unix)]
#[allow(clippy::unnecessary_cast)] // The numbers have other widths on macOS than on Linux.
pub fn free(folder: &Path) -> Option<u64> {
    // On macOS `statvfs` counts blocks in 32 bits, which a disk of more than 16 TB does not fit into.
    #[cfg(target_os = "macos")]
    use libc::statfs as ask;
    #[cfg(not(target_os = "macos"))]
    use libc::statvfs as ask;
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(folder.as_os_str().as_bytes()).ok()?;
    let mut answer = std::mem::MaybeUninit::<ask>::zeroed();
    // SAFETY: `name` ends in a zero, and every bit pattern of `answer` is a value.
    let answer = unsafe {
        if ask(name.as_ptr(), answer.as_mut_ptr()) != 0 {
            return None;
        }
        answer.assume_init()
    };
    #[cfg(target_os = "macos")]
    let block = answer.f_bsize;
    #[cfg(not(target_os = "macos"))]
    let block = answer.f_frsize;
    (answer.f_bavail as u64).checked_mul(block as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_disk_of_a_folder_has_some_room_and_no_folder_has_none() {
        let folder = std::env::temp_dir();
        assert!(free(&folder).is_some_and(|bytes| bytes > 0));
        assert_eq!(free(&folder.join("no such folder").join("x")), None);
    }
}
