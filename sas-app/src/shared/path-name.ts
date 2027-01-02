import { wholeText } from './cut-text';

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

/** How much of a name is kept. A system takes 255 bytes (Linux) or units (macOS, Windows); dates and endings follow the name. */
const NAME_BYTES = 200;
const bytesOf = (letter: string): number => { const at = letter.codePointAt(0)!; return at < 0x80 ? 1 : at < 0x800 ? 2 : at < 0x10000 ? 3 : 4; };

/** The first letters of `name` that fit, all of them whole, with `end` behind them. */
export function cutForFile(name: string, units: number, end = ''): string {
  let [length, bytes, out] = [end.length, [...end].reduce((sum, letter) => sum + bytesOf(letter), 0), ''];
  for (const letter of wholeText(name)) {
    length += letter.length;
    bytes += bytesOf(letter);
    if (length > units || bytes > NAME_BYTES) break;
    out += letter;
  }
  return out === name ? out + end : out.trimEnd() + end;
}

/** `name` for a file or a folder on every system, without its ending. `with`: what stands for a letter that no file name may have. */
export function fileBase(name: string, { fallback = 'Untitled', units = 120, with: instead = ' ' } = {}): string {
  const plain = name
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, instead).replace(/\s+/g, ' ')
    .replace(/^[. ]+/, '');
  return withoutDeviceName(folderName(cutForFile(folderName(plain), units)) || fallback);
}
