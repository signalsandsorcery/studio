/**
 * The intent contexts every mutation runs in (S-387 + S-390).
 *
 * - The EXECUTE context (S-387, moved here from tool-registry.ts unchanged): `ToolRegistry.execute()` runs each
 *   call inside it, so nested calls inherit the top-level call's provenance, actor and intent.
 * - The USER-INTENT context (S-390): `runUserIntent()` (services/user-intent.ts) runs an IPC mutation the person
 *   made at the app's own UI inside it. It is a SEPARATE store on purpose: the registry, the plugin host and the
 *   approval gate never see it, so a registry call made inside an IPC handler stays a top-level call exactly as
 *   before S-390 (own intent, own gates). Only the event bus reads it, to stamp the intent on the events the
 *   handler emits directly.
 *
 * Kept in its own module so the event bus can read the contexts without importing the registry (a cycle).
 */
import { AsyncLocalStorage } from 'async_hooks';
import type { Provenance } from '../../shared/types/domain-events';
import type { Actor } from '../../shared/types/actor';

/**
 * Stored on the AsyncLocalStorage so any awaited descendant call — including nested `execute()` invocations from
 * inside a handler — can recover the originating execution context. The C-12 fix in `docs/chat-cli-architecture.md`.
 */
export interface ExecuteAsyncContext {
  provenance: Provenance;
  /** S-387: the structured actor of the top-level call (nested calls inherit it with the intent). */
  actor: Actor;
  /** S-387: the intent this call belongs to — the top-level call's id; nested calls share it. */
  intentId: string;
  /**
   * S-390: set when this context is a `ui.*` command the CommandGateway is having the renderer perform. IPC
   * handlers the renderer calls while performing it run inside this context, so their mutations ride the
   * command's intent and carry its actor (IPC provenance passthrough).
   */
  viaUi?: true;
}

export const executeContextStorage = new AsyncLocalStorage<ExecuteAsyncContext>();

/**
 * Read the current `execute()` context, if we're inside one. Returns `undefined` for top-level callers (the IPC
 * layer, tests, etc.) — those should pass an explicit `ExecuteOptions.provenance` or accept the `'system'` default.
 */
export function getCurrentExecuteContext(): ExecuteAsyncContext | undefined {
  return executeContextStorage.getStore();
}

/** Run `fn` inside an existing execute context (the CommandGateway's in-flight command, S-390). */
export function runInExecuteContext<R>(ctx: ExecuteAsyncContext, fn: () => R): R {
  return executeContextStorage.run(ctx, fn);
}

/** S-390: an IPC mutation's own intent (the person at the app's UI). */
export interface UserIntentContext {
  intentId: string;
  actor: Actor;
  provenance: Provenance;
  /** The IPC channel (or service entry point) that opened it. */
  name: string;
}

export const userIntentStorage = new AsyncLocalStorage<UserIntentContext>();

export function getCurrentUserIntent(): UserIntentContext | undefined {
  return userIntentStorage.getStore();
}

/** The intent an event emitted right now belongs to: the execute context first, else a user intent. */
export function currentIntentStamp(): { intentId: string; actor: Actor; provenance: Provenance } | undefined {
  const exec = executeContextStorage.getStore();
  if (exec) return { intentId: exec.intentId, actor: exec.actor, provenance: exec.provenance };
  const user = userIntentStorage.getStore();
  if (user) return { intentId: user.intentId, actor: user.actor, provenance: user.provenance };
  return undefined;
}
