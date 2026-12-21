/**
 * Pure zero-Node control-character stripping and display/file name sanitization
 * helpers shared across Electron main services and Web Lab persistence.
 */

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;
// eslint-disable-next-line no-control-regex
const UNSAFE_FILENAME_CHARS_RE = /[<>:"/\\|?*\u0000-\u001f]/g;

export function stripControlChars(input: string): string {
  return input.replace(CONTROL_CHARS_RE, '');
}

export function sanitizeDisplayName(raw: unknown, maxLen = 80): string {
  if (typeof raw !== 'string') return '';
  return stripControlChars(raw).trim().slice(0, maxLen);
}

export function sanitizeFileBaseName(
  raw: unknown,
  fallback = 'scene',
  replacement = '_',
): string {
  const str = typeof raw === 'string' && raw.length > 0 ? raw : fallback;
  return str.replace(UNSAFE_FILENAME_CHARS_RE, replacement);
}
