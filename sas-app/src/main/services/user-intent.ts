/**
 * User intents (chat-to-DAW M0, S-390; mgmt's D-185 ruling on S-387 item 2: "every user mutation gets an
 * intentId").
 *
 * S-387 gave every `ToolRegistry.execute()` an intent. A person's gestures at the app's own UI mostly reach main as
 * IPC handlers that mutate directly and emit `DomainEventBus` events with provenance 'user', bypassing the intent
 * log. This module is the ONE sanctioned way to do that:
 *
 *  - `userIntentHandler(channel, handler)` wraps a mutating `ipcMain.handle` handler: the call opens an intent
 *    (actor `local:owner`, tool = the channel) in the intent log and runs inside the user-intent context, so every
 *    event the handler (or a service it calls) emits carries that `intentId`. The registry never sees this context
 *    (a separate store, services/execute-context.ts), so a registry call inside still opens its own top-level intent
 *    with its own gates, exactly as before.
 *  - `toolBackedIpcHandler(channel, handler)` wraps a channel whose mutation IS a registry call (the registry logs
 *    its intent); it only adds the passthrough below.
 *  - `runUserIntent(name, params, fn)` is the same for service entry points (rides an enclosing intent when there is
 *    one).
 *  - `userEventOptions()` / `userProvenance()` / `userExecuteOptions()` replace the hardcoded `'user'`.
 *
 * IPC provenance passthrough: while the CommandGateway has the renderer perform a `ui.*` command (an agent's), the
 * IPC handlers that command's gesture calls run inside the command's execute context (`viaUi`): they ride its intent
 * and carry its actor. Everywhere else the provenance is 'user', byte-for-byte as before (D-185: gating unchanged).
 */
import type { IpcMainInvokeEvent, ipcMain } from 'electron';
import type { DomainEvent, Provenance } from '../../shared/types/domain-events';
import { LOCAL_OWNER_ACTOR, isActor, legacyProvenance, type Actor } from '../../shared/types/actor';
import * as crypto from 'crypto';
import { IntentLog, type IntentHandle } from './intent-log';
import { DomainEventBus } from './domain-event-bus';
import {
  getCurrentExecuteContext,
  getCurrentUserIntent,
  runInExecuteContext,
  userIntentStorage,
  type ExecuteAsyncContext,
} from './execute-context';
import { activeUiCommandFor } from './ui-command-context';
import { ipcChannelFieldKeys } from './command-fields';

/**
 * User mutations the IPC coverage ledger keeps OUT of the agent surface (so they are not `kind: 'mutating'` there)
 * that are still the person's mutations and get an intent: a track created from a panel's preset picker.
 */
export const USER_MUTATION_CHANNELS_OUTSIDE_LEDGER: readonly string[] = ['project-binding:create-track-with-preset'];

/** The person at a panel (a PluginHost method a panel called): the owner, through the plugin surface. */
export function panelUserActor(): Actor {
  return { ...LOCAL_OWNER_ACTOR, surface: 'plugin' };
}

/**
 * The bound project. Required lazily and synchronously: the binding service's import graph is heavy (IPC modules load
 * early, and tests mock electron thinly), and the intent must open without a tick so the handler starts exactly
 * when it did unwrapped.
 */
function currentProjectId(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('../../music-engine/services/project-binding-service') as {
      projectBindingService?: { getCurrentProject(): { id?: string } | null | undefined };
    };
    return mod.projectBindingService?.getCurrentProject()?.id ?? null;
  } catch {
    return null;
  }
}

/** A handler result that reports failure without throwing (`{ success: false }`). */
function reportsFailure(result: unknown): string | null {
  if (result === null || typeof result !== 'object') return null;
  const r = result as { success?: unknown; error?: unknown; message?: unknown };
  if (r.success !== false) return null;
  return typeof r.error === 'string' ? r.error : typeof r.message === 'string' ? r.message : 'failed';
}

export interface RunUserIntentOptions {
  /** Who acted (default: the local owner at the UI). */
  actor?: Actor;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { then?: unknown }).then === 'function';
}

/**
 * The core: open the intent, run `fn` inside the user-intent context and record the outcome — synchronously when
 * `fn` returns a plain value (a sync IPC handler stays sync), on settle when it returns a promise. `fn` always starts
 * synchronously, so a wrapped handler keeps its place in any queue it joins.
 */
function withUserIntent<R>(name: string, params: unknown, fn: () => R, opts?: RunUserIntentOptions): R {
  if (getCurrentExecuteContext() !== undefined || getCurrentUserIntent() !== undefined) return fn();
  const actor = opts?.actor ?? LOCAL_OWNER_ACTOR;
  const log = IntentLog.getInstance();
  // Defensive against a test double of the log or the bus: an intent must never break the user's mutation.
  const fieldKeys = ipcChannelFieldKeys(name);
  const begun: IntentHandle | undefined = log?.begin({
    projectId: currentProjectId(),
    actor,
    tool: name,
    params,
    status: 'pending',
    ...(fieldKeys ? { fieldKeys } : {}),
  });
  const handle: IntentHandle = begun ?? { intentId: `int_${crypto.randomUUID()}`, seq: null };
  const eventTypes: string[] = [];
  let unsubscribe: () => void = (): void => undefined;
  try {
    const off = DomainEventBus.getInstance()?.subscribeAll((event: DomainEvent): void => {
      if (event.intentId === handle.intentId) eventTypes.push(event.type);
    });
    if (typeof off === 'function') unsubscribe = off;
  } catch {
    // no bus (a test double): the outcome just lists no event types
  }
  const succeed = (result: unknown): void => {
    unsubscribe();
    const failure = reportsFailure(result);
    log?.end(handle, { status: failure === null ? 'applied' : 'failed', ...(failure !== null ? { error: failure } : {}), eventTypes });
  };
  const fail = (err: unknown): void => {
    unsubscribe();
    log?.end(handle, { status: 'failed', error: err instanceof Error ? err.message : String(err), eventTypes });
  };
  let result: R;
  try {
    result = userIntentStorage.run({ intentId: handle.intentId, actor, provenance: 'user', name }, fn);
  } catch (err: unknown) {
    fail(err);
    throw err;
  }
  if (isThenable(result)) {
    result.then(succeed, fail);
    return result;
  }
  succeed(result);
  return result;
}

/**
 * Run a user mutation inside an intent. Rides the enclosing intent when there is one (an execute context — a tool,
 * or a gateway `ui.*` command — or another user intent); otherwise opens one in the intent log, runs `fn` inside
 * the user-intent context and records the outcome (applied / failed, and the event types emitted under it).
 */
export async function runUserIntent<R>(name: string, params: unknown, fn: () => Promise<R> | R, opts?: RunUserIntentOptions): Promise<R> {
  return withUserIntent(name, params, fn, opts);
}

function senderIdOf(event: unknown): number | undefined {
  const sender = (event as { sender?: { id?: unknown } } | null | undefined)?.sender;
  return typeof sender?.id === 'number' ? sender.id : undefined;
}

/**
 * The gateway command the renderer behind `event` is performing right now, if any.
 *
 * M0 limitation (mgmt-accepted, D-185 S-390 decision 8): the passthrough is PER WINDOW. While an agent's narrated
 * command is in flight in a window, ANY mutating IPC from that window (including a gesture the person makes at the same
 * moment) is attributed to that command's intent and actor. Per-call tagging (the command stamps its own IPC calls) is on
 * the M1 list; the apply gate checks that narrated commands are short enough for this to rarely matter.
 */
function uiCommandContextFor(event: unknown): ExecuteAsyncContext | undefined {
  const id = senderIdOf(event);
  return id === undefined ? undefined : activeUiCommandFor(id);
}

/**
 * S-390 per-call tagging (mgmt ruling on the S-393 live replay): a UI REACTION — the renderer's UIOrchestrator
 * answering an agent's domain event, e.g. the deck following `scene_activate` — puts the triggering event's
 * `{ intentId, actor }` on its IPC payload as `trigger`. That write is part of the triggering intent, so it runs in
 * that intent's context (its actor, its intent id) instead of opening a local-owner intent. Only a well-formed
 * trigger counts (an `int_` intent id and a structured Actor); anything else is ignored.
 */
function triggerContextFor(args: readonly unknown[]): ExecuteAsyncContext | undefined {
  const payload = args[0];
  if (payload === null || typeof payload !== 'object') return undefined;
  const trigger = (payload as { trigger?: unknown }).trigger;
  if (trigger === null || typeof trigger !== 'object') return undefined;
  const { intentId, actor } = trigger as { intentId?: unknown; actor?: unknown };
  if (typeof intentId !== 'string' || !intentId.startsWith('int_') || !isActor(actor)) return undefined;
  return { provenance: legacyProvenance(actor), actor, intentId, viaUi: true };
}

/**
 * An `ipcMain.handle` listener, typed exactly as Electron types it (so a wrapped handler's parameters keep the
 * types they had unwrapped).
 */
export type IpcInvokeHandler = Parameters<typeof ipcMain.handle>[1];
/** The same with the types of its own handler: what the page is answered stays known to the compiler. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as Electron types a listener's arguments
type TypedHandler<A extends any[], R> = (event: IpcMainInvokeEvent, ...args: A) => R;

/**
 * Wrap a mutating IPC handler: one user intent per call (the channel is the intent's tool), or — while the
 * renderer performs an agent's `ui.*` command — the command's intent and actor.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see TypedHandler
export function userIntentHandler<A extends any[], R>(channel: string, handler: TypedHandler<A, R>): TypedHandler<A, R> {
  return (event, ...args) => {
    const viaUi = uiCommandContextFor(event) ?? triggerContextFor(args);
    if (viaUi) return runInExecuteContext(viaUi, () => handler(event, ...args));
    return withUserIntent(channel, args, () => handler(event, ...args));
  };
}

/**
 * Wrap an IPC handler whose mutation is a `ToolRegistry.execute()` call (it opens its own intent): only the
 * passthrough — while the renderer performs an agent's `ui.*` command, the handler runs in that command's context.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see TypedHandler
export function toolBackedIpcHandler<A extends any[], R>(_channel: string, handler: TypedHandler<A, R>): TypedHandler<A, R> {
  return (event, ...args) => {
    const viaUi = uiCommandContextFor(event) ?? triggerContextFor(args);
    if (viaUi) return runInExecuteContext(viaUi, () => handler(event, ...args));
    return handler(event, ...args);
  };
}

/**
 * `pluginHost:invoke`: a PluginHost method a panel calls. The methods the PluginHost coverage ledger classifies
 * as mutating open a user intent (actor: the owner through the panel, tool `pluginHost:<plugin>.<method>`) or ride
 * an agent's in-flight `ui.*` command; every other method runs as before.
 */
export function pluginHostIntentHandler(isMutating: (method: string) => boolean, handler: IpcInvokeHandler): IpcInvokeHandler {
  return (event: IpcMainInvokeEvent, ...args: unknown[]): unknown => {
    const [pluginId, method] = args;
    if (typeof method !== 'string' || !isMutating(method)) return handler(event, ...args);
    const viaUi = uiCommandContextFor(event);
    if (viaUi) return runInExecuteContext(viaUi, () => handler(event, ...args));
    return withUserIntent(`pluginHost:${String(pluginId)}.${method}`, { pluginId, method, args: args[2] }, () => handler(event, ...args), {
      actor: panelUserActor(),
    });
  };
}

/**
 * The provenance a user-gesture mutation reports. 'user' — exactly as the hardcoded value it replaces — except
 * while a gateway `ui.*` command is being performed, when it is that command's (the agent's / CLI's).
 */
export function userProvenance(): Provenance {
  const exec = getCurrentExecuteContext();
  return exec?.viaUi ? exec.provenance : 'user';
}

/** `makeDomainEvent` options for a user-gesture event (see {@link userProvenance}); the actor matches. */
export function userEventOptions(): { provenance: Provenance; actor: Actor } {
  const exec = getCurrentExecuteContext();
  if (exec?.viaUi) return { provenance: exec.provenance, actor: exec.actor };
  const user = getCurrentUserIntent();
  return { provenance: 'user', actor: user?.actor ?? LOCAL_OWNER_ACTOR };
}

/**
 * `ToolRegistry.execute` options for an IPC handler's registry call: `{ provenance: 'user' }` as before, or nothing
 * inside a gateway `ui.*` command (the call nests in the command's intent and inherits its actor).
 */
export function userExecuteOptions(): { provenance?: Provenance } {
  return getCurrentExecuteContext()?.viaUi ? {} : { provenance: 'user' };
}
