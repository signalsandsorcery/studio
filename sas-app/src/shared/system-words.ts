/** What a sentence calls the machine and its file manager: a musician on Windows is never told about "this Mac". */
export interface SystemWords {
  /** In the middle of a sentence. */
  thisComputer: 'this Mac' | 'this computer';
  /** After "in". */
  fileManager: 'Finder' | 'Explorer' | 'the file manager';
  /** The button that opens the folder of a file. */
  reveal: 'Reveal in Finder' | 'Show in Explorer' | 'Show in folder';
}

export function systemWordsFor(platform: string): SystemWords {
  if (platform === 'darwin') return { thisComputer: 'this Mac', fileManager: 'Finder', reveal: 'Reveal in Finder' };
  if (platform === 'win32') return { thisComputer: 'this computer', fileManager: 'Explorer', reveal: 'Show in Explorer' };
  return { thisComputer: 'this computer', fileManager: 'the file manager', reveal: 'Show in folder' };
}

/** The system this runs on: Node's name for it in the main process, the browser's in a window. */
function here(): string {
  if (typeof process !== 'undefined' && process.platform) return process.platform;
  const p = typeof navigator !== 'undefined' ? navigator.platform.toUpperCase() : '';
  return p.includes('MAC') ? 'darwin' : p.startsWith('WIN') ? 'win32' : 'linux';
}

export const SYSTEM_WORDS: SystemWords = systemWordsFor(here());
