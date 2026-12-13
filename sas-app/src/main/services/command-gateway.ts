/**
 * CommandGateway (chat-to-DAW M0, S-390; design C): every agent-facing `ui.*` command is a registry tool
 * (`ui.scene.select` → `ui_scene_select`, `sas ui scene select`) whose handler asks the renderer to PERFORM the
 * command — with the component's own handler, instant or narrated — over the `ui:command` IPC, correlated by id and
 * bounded by the command's timeout. The renderer posts its catalogue on boot (`ui:catalogue`); with no window, a
 * destroyed one, or no catalogue yet (headless, a test, a renderer still booting) the tool answers with remediation
 * `ui_unavailable`.
 *
 * While a command is in flight, the IPC handlers that renderer calls run inside the command's execute context
 * (`ui-command-context.ts`): their mutations ride the `ui_*` tool's intent and carry its actor. A command with no
 * registry-tool effect (view-only, or panel-internal) emits a `uiEvent` (UiEventBus), never a domain event.
 */
import * as crypto from 'crypto';
import type { OperationResult } from '../../shared/types/tool-registry.types';
import type { RemediationCategory } from '../../shared/types/tool-result';
import { SYSTEM_ACTOR } from '../../shared/types/actor';
import {
  findCoreCommand,
  toolNameForCommand,
  validateUiArgs,
  type UiCommandDescriptor,
  type UiPerformance,
} from '../../shared/ui-commands/catalogue';
import type {
  UiCataloguePost,
  UiErrorCode,
  UiFindQuery,
  UiPerformResult,
  UiReply,
  UiRequest,
} from '../../shared/ui-commands/protocol';
import { getCurrentExecuteContext, type ExecuteAsyncContext } from './execute-context';
import { mkRemediation } from './next-steps-engine';
import { setActiveUiCommand } from './ui-command-context';
import { UiEventBus } from './ui-event-bus';

/** The slice of a BrowserWindow the gateway uses (a real one in the app; a double in tests). */
export interface GatewayWindow {
  isDestroyed(): boolean;
  webContents: {
    id: number;
    send(channel: string, payload: unknown): void;
    isDestroyed?(): boolean;
  };
}

/** Observation queries answer fast; they never wait behind a performing command. */
export const UI_QUERY_TIMEOUT_MS = 5_000;

export const UI_COMMAND_CHANNEL = 'ui:command';

interface Pending {
  senderId: number;
  resolve(reply: UiReply): void;
  timer: ReturnType<typeof setTimeout>;
}

export type GatewayAvailability =
  | { ok: true; window: GatewayWindow; catalogue: UiCataloguePost }
  | { ok: false; reason: string };

/** Distributes Omit over the request union. */
type UiRequestBody = UiRequest extends infer R ? (R extends UiRequest ? Omit<R, 'correlationId'> : never) : never;

function uiUnavailable(action: string, reason: string): OperationResult {
  return {
    success: false,
    action,
    message: `'${action}' needs the app's window: ${reason}`,
    error: 'ui_unavailable',
    remediation: mkRemediation('ui_unavailable', { reason }),
  };
}

function remediationFor(code: UiErrorCode, args: Record<string, unknown>): RemediationCategory {
  switch (code) {
    case 'unknown_command':
    case 'target_unavailable':
      return 'ui_unavailable';
    case 'invalid_args':
      return 'validation_failed';
    case 'not_found':
      return typeof args.trackId === 'string' ? 'track_not_found' : typeof args.sceneId === 'string' ? 'scene_not_found' : 'validation_failed';
    default:
      return 'unknown';
  }
}

export class CommandGateway {
  private static instance: CommandGateway | null = null;

  private windowProvider: (() => GatewayWindow | null) | null = null;
  private catalogues = new Map<number, UiCataloguePost>();
  private pending = new Map<string, Pending>();
  /** One performed command at a time per window. */
  private chains = new Map<number, Promise<unknown>>();

  static getInstance(): CommandGateway {
    if (!CommandGateway.instance) CommandGateway.instance = new CommandGateway();
    return CommandGateway.instance;
  }

  /** Tests. */
  static resetForTests(): CommandGateway {
    CommandGateway.instance = new CommandGateway();
    return CommandGateway.instance;
  }

  setWindowProvider(provider: (() => GatewayWindow | null) | null): void {
    this.windowProvider = provider;
  }

  /** `ui:catalogue`: the renderer posts what it can perform. Returns what the gateway knows of it. */
  acceptCatalogue(senderId: number, post: unknown): { accepted: number; agentCommands: string[] } {
    const commands = Array.isArray((post as UiCataloguePost | null)?.commands) ? (post as UiCataloguePost).commands : [];
    const clean = commands.filter(
      (c: unknown): c is { id: string; agent: boolean } =>
        typeof (c as { id?: unknown }).id === 'string' && typeof (c as { agent?: unknown }).agent === 'boolean'
    );
    const version = typeof (post as UiCataloguePost | null)?.version === 'number' ? (post as UiCataloguePost).version : 0;
    this.catalogues.set(senderId, { version, commands: clean });
    return { accepted: clean.length, agentCommands: clean.filter((c) => c.agent).map((c) => c.id) };
  }

  /** The window the gateway would drive, with its posted catalogue — or why there is none. */
  availability(): GatewayAvailability {
    const win = this.windowProvider?.() ?? null;
    if (!win) return { ok: false, reason: 'no app window (headless or not created yet)' };
    if (win.isDestroyed() || win.webContents.isDestroyed?.() === true) return { ok: false, reason: 'the app window is closed' };
    const catalogue = this.catalogues.get(win.webContents.id);
    if (!catalogue) return { ok: false, reason: 'the renderer has not posted its command catalogue (still booting?)' };
    return { ok: true, window: win, catalogue };
  }

  /** `ui:commandResult`: a correlated reply. False when nothing waits for it (late, or another window's). */
  handleReply(senderId: number, reply: unknown): boolean {
    const id = (reply as { correlationId?: unknown } | null)?.correlationId;
    if (typeof id !== 'string') return false;
    const waiting = this.pending.get(id);
    if (!waiting || waiting.senderId !== senderId) return false;
    this.pending.delete(id);
    clearTimeout(waiting.timer);
    waiting.resolve(reply as UiReply);
    return true;
  }

  /** Send one request to the window and wait for its correlated reply (or a timeout reply). */
  request(win: GatewayWindow, body: UiRequestBody, timeoutMs: number): Promise<UiReply> {
    const correlationId = `uic_${crypto.randomUUID()}`;
    const senderId = win.webContents.id;
    return new Promise<UiReply>((resolve: (reply: UiReply) => void) => {
      const timer = setTimeout(() => {
        this.pending.delete(correlationId);
        resolve({ correlationId, ok: false, code: 'failed', error: `timeout: the renderer did not answer within ${timeoutMs} ms` });
      }, timeoutMs);
      this.pending.set(correlationId, { senderId, resolve, timer });
      try {
        win.webContents.send(UI_COMMAND_CHANNEL, { ...body, correlationId } as UiRequest);
      } catch (err: unknown) {
        this.pending.delete(correlationId);
        clearTimeout(timer);
        resolve({ correlationId, ok: false, code: 'target_unavailable', error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  /** In-flight requests (tests / diagnostics). */
  pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Perform a `ui.*` command through the renderer. Called from the `ui_*` tool's handler, so the current execute
   * context is that call's (its actor and intent); `logsIntent` says whether that call logged an intent.
   */
  async perform(commandId: string, args: Record<string, unknown>, performance: UiPerformance, opts: { logsIntent: boolean }): Promise<OperationResult> {
    const action = toolNameForCommand(commandId);
    const descriptor: UiCommandDescriptor | undefined = findCoreCommand(commandId);
    if (!descriptor) return { success: false, action, message: `Unknown ui command '${commandId}'`, error: 'unknown_command' };
    const invalid = validateUiArgs(descriptor, args);
    if (invalid) {
      return { success: false, action, message: `Invalid arguments: ${invalid}`, error: invalid, remediation: mkRemediation('validation_failed', { reason: invalid }) };
    }
    const avail = this.availability();
    if (!avail.ok) return uiUnavailable(action, avail.reason);
    if (!avail.catalogue.commands.some((c) => c.id === commandId)) {
      return uiUnavailable(action, `the renderer does not implement ${commandId} (catalogue v${avail.catalogue.version})`);
    }

    const ctx: ExecuteAsyncContext = getCurrentExecuteContext() ?? { provenance: 'system', actor: SYSTEM_ACTOR, intentId: 'none' };
    const win = avail.window;
    const winId = win.webContents.id;
    const run = async (): Promise<UiReply> => {
      const clear = setActiveUiCommand(winId, ctx);
      try {
        return await this.request(
          win,
          {
            kind: 'perform',
            commandId,
            args,
            performance,
            actor: { participantId: ctx.actor.participantId, kind: ctx.actor.kind },
            ...(opts.logsIntent ? { intentId: ctx.intentId } : {}),
          },
          descriptor.timeoutMs
        );
      } finally {
        clear();
      }
    };
    const previous = this.chains.get(winId) ?? Promise.resolve();
    const current = previous.then(run, run);
    this.chains.set(winId, current.catch((): void => undefined));
    const reply = await current;

    if (!reply.ok) {
      const category = remediationFor(reply.code, args);
      return {
        success: false,
        action,
        message: `${descriptor.title} failed: ${reply.error}`,
        error: reply.code,
        remediation: mkRemediation(category, {
          reason: reply.error,
          ...(reply.error.startsWith('timeout') ? { fix: 'The command may still be running: read ui_view_state before retrying.' } : {}),
        }),
      };
    }
    const data = reply.data as UiPerformResult;
    if (descriptor.effect === null) {
      UiEventBus.getInstance().emit({
        type: 'ui:command-performed',
        commandId,
        args,
        performance,
        changed: data.changed === true,
        steps: Array.isArray(data.steps) ? data.steps : [],
        actor: ctx.actor,
        ...(opts.logsIntent ? { intentId: ctx.intentId } : {}),
        timestamp: Date.now(),
      });
    }
    return {
      success: true,
      action,
      message: data.changed === false ? `${descriptor.title}: already so, nothing to do` : `${descriptor.title}: done (${performance})`,
      changes: {
        commandId,
        performance,
        changed: data.changed === true,
        steps: Array.isArray(data.steps) ? data.steps : [],
        durationMs: typeof data.durationMs === 'number' ? data.durationMs : null,
        ...(data.detail ? { detail: data.detail } : {}),
        ...(descriptor.effect ? { effectTool: descriptor.effect.tool } : {}),
      },
    };
  }

  /** Ask the renderer a question (view state, find). */
  async query(kind: 'view-state', action: string): Promise<OperationResult>;
  async query(kind: 'find', action: string, query: UiFindQuery): Promise<OperationResult>;
  async query(kind: 'view-state' | 'find', action: string, query?: UiFindQuery): Promise<OperationResult> {
    const avail = this.availability();
    if (!avail.ok) return uiUnavailable(action, avail.reason);
    const reply = await this.request(
      avail.window,
      kind === 'view-state' ? { kind: 'view-state' } : { kind: 'find', query: query ?? {} },
      UI_QUERY_TIMEOUT_MS
    );
    if (!reply.ok) {
      return { success: false, action, message: `${action} failed: ${reply.error}`, error: reply.code, remediation: mkRemediation(remediationFor(reply.code, {}), { reason: reply.error }) };
    }
    return { success: true, action, message: `${action}: ok`, changes: reply.data as Record<string, unknown> };
  }

  /** The window to capture (ui_screenshot), or why there is none. Needs no catalogue. */
  windowForCapture(): { ok: true; window: GatewayWindow } | { ok: false; reason: string } {
    const win = this.windowProvider?.() ?? null;
    if (!win) return { ok: false, reason: 'no app window (headless or not created yet)' };
    if (win.isDestroyed()) return { ok: false, reason: 'the app window is closed' };
    return { ok: true, window: win };
  }
}
