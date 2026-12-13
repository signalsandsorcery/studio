// Minimal fs/promises polyfill for browser context
// This provides stub implementations for fs.promises functions

export async function readFile(): Promise<string> {
  return '';
}

export async function writeFile(): Promise<void> {
  return;
}

export async function mkdir(): Promise<void> {
  return;
}

export async function readdir(): Promise<string[]> {
  return [];
}

export async function stat(): Promise<{ isDirectory: () => boolean; isFile: () => boolean }> {
  return { isDirectory: () => false, isFile: () => false };
}

export default {
  readFile,
  writeFile,
  mkdir,
  readdir,
  stat
};
