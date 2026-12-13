/**
 * S-487 (L5 S4): marks the execution of a CORE handler (tools/core/core-tool-handlers.ts), the only code that may
 * resolve selectors against a core project's document for a write (S3 r3's resolver gate, resolver-source.ts
 * `coreResolverRefusal`, refuses every other caller). `ToolRegistry.execute` runs each core handler inside it; legacy
 * handlers never run on a core project, and the IPC and panel doors refuse there, so nothing else carries the mark.
 * A leaf module (AsyncLocalStorage only), so the resolvers can read it without importing the registry.
 */
import { AsyncLocalStorage } from 'async_hooks';

const storage = new AsyncLocalStorage<{ tool: string }>();

export function runCoreRouted<R>(tool: string, fn: () => R): R {
  return storage.run({ tool }, fn);
}

/** The core-routed tool running now, or undefined. */
export function currentCoreRoutedTool(): string | undefined {
  return storage.getStore()?.tool;
}
