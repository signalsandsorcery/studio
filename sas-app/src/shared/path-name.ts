/** The last part of a path, for a sentence. A backslash separates in a Windows path only; elsewhere it is a letter of the name. */
export function lastPathPart(path: string): string {
  const windows = /^([A-Za-z]:[\\/]|\\\\)/.test(path);
  return path.split(windows ? /[\\/]/ : '/').pop() ?? '';
}
