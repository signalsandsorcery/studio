/**
 * Pure zero-Node audio file extension constants and helpers shared across
 * Electron core sample handlers and Web Lab browser sample roots.
 */

export const AUDIO_FILE_EXTENSIONS: readonly string[] = [
  '.wav',
  '.aiff',
  '.aif',
  '.mp3',
  '.flac',
  '.ogg',
];

export function normalizeAudioExtension(ext: unknown): string | null {
  if (typeof ext !== 'string') return null;
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

export function extractAudioExtension(filePath: string): string {
  const slashIdx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const base = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
  const dotIdx = base.lastIndexOf('.');
  return dotIdx >= 0 ? base.slice(dotIdx).toLowerCase() : '';
}

export function isSupportedAudioExtension(
  filePathOrExt: unknown,
  allowed: readonly string[] = AUDIO_FILE_EXTENSIONS,
): boolean {
  if (typeof filePathOrExt !== 'string') return false;
  const trimmed = filePathOrExt.trim();
  if (!trimmed) return false;
  const ext = trimmed.includes('.') ? extractAudioExtension(trimmed) : normalizeAudioExtension(trimmed);
  return ext !== null && allowed.includes(ext);
}
