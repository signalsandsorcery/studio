/** The last part of a path, for a sentence. A backslash separates in a Windows path only; elsewhere it is a letter of the name. */
export function lastPathPart(path: string): string {
  const windows = /^([A-Za-z]:[\\/]|\\\\)/.test(path);
  return path.split(windows ? /[\\/]/ : '/').pop() ?? '';
}

/**
 * `name` with a `_` behind a word Windows keeps for devices ("Aux" → "Aux_"): Windows 10 and many unzip programs refuse
 * a file or folder of that name, whatever its extension. On every system, since an export travels.
 */
export function withoutDeviceName(name: string): string {
  return name.replace(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?=\.|$)/i, '$1_');
}

/** `name` for a folder: no dots or spaces at its end, which Windows' own programs cannot open. */
export function folderName(name: string): string {
  return name.replace(/[. ]+$/, '');
}
