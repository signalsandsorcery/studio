/**
 * The system refused a read or a write because the drive or the network folder is not there any more: a stick pulled
 * out, a disk that sleeps for good, a server that is gone. The text ends in the system's number, and on Windows the
 * words before it are in the user's language. There 3 is a path that is not there, 21 a drive that is not ready, 53,
 * 55, 59, 64 and 67 a network folder that is gone, 121 one that does not answer, 1231 and 1232 a network that this computer
 * has lost, and 433, 1006, 1167 and 1617 a device that was taken away; elsewhere it is ENXIO (6) or ENODEV (19).
 *
 * The engine has the other half of this list: `os_passes` in its package crate names the causes after which it writes
 * again by itself. A number that is added here belongs there too. It also has 4 (too many open files) and 1295 (a quota
 * is used up), where no drive is gone; and it leaves out 3, which a deleted folder gives as well: it looks whether the
 * project's own folder is there.
 */
export function isDriveGoneText(text: unknown, platform: NodeJS.Platform): boolean {
  const codes = platform === 'win32' ? '3|21|53|55|59|64|67|121|433|1006|1167|1231|1232|1617' : '6|19';
  return typeof text === 'string' && new RegExp(`\\b(ENXIO|ENODEV)\\b|\\(os error (${codes})\\)`).test(text);
}

/**
 * May the project's drive or folder be gone? The engine says that the folder is not where it was, by its place alone; and on
 * macOS and Linux a drive that was pulled out answers like one that is damaged, or like a file that was deleted: ENOENT
 * (2), EIO (5), EBADF (9), ENOTDIR (20). Whoever reads one of these looks whether the project's folder is still there.
 */
export function mayBeDriveGoneText(text: unknown, platform: NodeJS.Platform): boolean {
  if (typeof text !== 'string') return false;
  return text.includes('the package folder was moved, renamed or replaced') || (platform !== 'win32' && /\(os error (2|5|9|20)\)/.test(text));
}
