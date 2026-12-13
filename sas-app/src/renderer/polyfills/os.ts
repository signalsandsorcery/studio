// Minimal os polyfill for browser context
// Provides stub implementations for os functions that might be called in the browser

export function homedir(): string {
  // In browser context, return empty string - actual preset discovery happens in main process
  return '';
}

export function platform(): string {
  return 'browser';
}

export function tmpdir(): string {
  return '/tmp';
}

export default {
  homedir,
  platform,
  tmpdir
};
