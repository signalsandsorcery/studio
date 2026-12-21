// Browser-mode authentication & shim detection helper (allows local browser-mode
// track creation in DrumGeneratorPanel / LoopWorkstation without Clerk sign-in).

export function isBrowserShimActive(electronAPI: unknown): boolean {
  if (!electronAPI || typeof electronAPI !== 'object') return false;
  return (electronAPI as { __isBrowserShim?: unknown }).__isBrowserShim === true;
}

export function resolveEffectiveAuth(opts: {
  isE2ETestMode: boolean;
  isAuthenticated: boolean;
  electronAPI?: unknown;
}): boolean {
  return opts.isE2ETestMode || opts.isAuthenticated || isBrowserShimActive(opts.electronAPI);
}
