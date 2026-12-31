/**
 * Whether an address may go to the system's browser. A link can come from a song, a plugin or an answer of the server, and the
 * system opens whatever it is given: `file:///C:/…/x.exe` starts that program.
 */
export function isWebAddress(address: string): boolean {
  try {
    return ['https:', 'http:'].includes(new URL(address).protocol);
  } catch {
    return false;
  }
}
