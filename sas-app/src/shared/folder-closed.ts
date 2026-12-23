/**
 * The system refused a write because the folder (or its disk) may not be written: EACCES, EPERM or EROFS. The engine's
 * text ends in the system's number, and the words before it are in the user's language on Windows. There 5 is "access
 * denied" and 19 "write protected"; elsewhere those numbers mean other faults.
 */
export function isFolderClosedText(text: unknown, platform: NodeJS.Platform): boolean {
  const codes = platform === 'win32' ? '5|19' : '1|13|30';
  return typeof text === 'string' && new RegExp(`\\b(EACCES|EPERM|EROFS)\\b|\\(os error (${codes})\\)`).test(text);
}
