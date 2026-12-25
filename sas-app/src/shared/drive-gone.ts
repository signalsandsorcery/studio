/**
 * The system refused a read or a write because the drive or the network folder is not there any more: a stick pulled
 * out, a disk that sleeps for good, a server that is gone. The text ends in the system's number, and on Windows the
 * words before it are in the user's language. There 3 is a path that is not there, 21 a drive that is not ready, 53,
 * 55, 59 and 64 a network folder that is gone, and 433, 1006, 1167 and 1617 a device that was taken away; elsewhere it
 * is ENXIO (6) or ENODEV (19).
 */
export function isDriveGoneText(text: unknown, platform: NodeJS.Platform): boolean {
  const codes = platform === 'win32' ? '3|21|53|55|59|64|433|1006|1167|1617' : '6|19';
  return typeof text === 'string' && new RegExp(`\\b(ENXIO|ENODEV)\\b|\\(os error (${codes})\\)`).test(text);
}
