/**
 * Loader shim for `@earendil-works/pi-ai`.
 *
 * pi-ai is `"type": "module"` with an `exports` map that only exposes the
 * `"import"` condition — there is no CommonJS entry point. The Electron main
 * process compiles to CommonJS (`tsconfig.main.json` → `"module": "commonjs"`),
 * so a static `import { complete, getModel } from '@earendil-works/pi-ai'`
 * lowers to `require('@earendil-works/pi-ai')` and crashes the process at
 * launch with `No "exports" main defined`.
 *
 * The fix is to use a dynamic ESM `import()` at runtime. tsc's CommonJS lower
 * normally rewrites `await import(specifier)` to a require-based form (defeating
 * the purpose), so we wrap the import in a `new Function(...)` constructor —
 * the function body is parsed by V8, not by tsc, so the dynamic import survives
 * to runtime as a real ESM import.
 *
 * Tests mock THIS module rather than `@earendil-works/pi-ai` directly. That
 * also keeps Jest from trying to resolve pi-ai through its CJS resolver, which
 * fails for the same reason production does — the upstream package has no
 * `"require"` condition.
 */

import type {
  AssistantMessage,
  Context,
  Message,
  Tool,
  TextContent,
  ToolCall,
  Model,
  Provider,
  Api,
  KnownProvider,
} from '@earendil-works/pi-ai';

export type PiAiModule = {
  complete: <TApi extends Api>(
    model: Model<TApi>,
    context: Context,
    options?: Record<string, unknown>
  ) => Promise<AssistantMessage>;
  getModel: <TProvider extends KnownProvider>(
    provider: TProvider,
    modelId: string
  ) => Model<Api>;
};

// Re-export a minimal slice of the pi-ai surface as types so call sites can
// stay strongly typed without importing the package at module load time.
export type {
  AssistantMessage,
  Context,
  Message,
  Tool,
  TextContent,
  ToolCall,
  Model,
  Provider,
};

const dynamicImport = new Function(
  'specifier',
  'return import(specifier);'
) as (specifier: string) => Promise<unknown>;

let cached: Promise<PiAiModule> | null = null;

/**
 * Resolve the pi-ai module. Caches the loading promise so concurrent callers
 * share a single import. Tests should mock this module's exports rather than
 * mocking `@earendil-works/pi-ai` — see gateway-client.test.ts.
 */
export function loadPiAi(): Promise<PiAiModule> {
  if (cached) return cached;
  cached = dynamicImport('@earendil-works/pi-ai').then((mod) => mod as PiAiModule);
  return cached;
}

/** Test-only: drop the cached import so consecutive tests get fresh resolution. */
export function _resetPiAiCacheForTesting(): void {
  cached = null;
}
