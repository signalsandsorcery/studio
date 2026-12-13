/**
 * The renderer end of main's CommandGateway (S-390): posts the catalogue on boot, answers `ui:command` requests
 * (perform a command through the bus as the agent; read the view state; find elements) with a correlated reply.
 */
import type {
  UiCataloguePost,
  UiFindQuery,
  UiFindResult,
  UiPerformResult,
  UiReply,
  UiRequest,
  UiViewState,
} from '../../shared/ui-commands/protocol';
import type { CommandBus } from './bus';
import type { CommandRegistry } from './registry';
import type { CommandDefinition, CommandReport } from './types';

/** Bumped when the posted catalogue changes shape. */
export const UI_CATALOGUE_VERSION = 1;

/** What preload exposes as `window.electronAPI.uiCommands`. */
export interface UiCommandsBridge {
  postCatalogue(post: UiCataloguePost): Promise<unknown>;
  onRequest(callback: (request: UiRequest) => void): () => void;
  reply(reply: UiReply): Promise<unknown>;
}

export interface GatewayClientDeps {
  bus: CommandBus;
  registry: CommandRegistry;
  viewState(): UiViewState;
  find(query: UiFindQuery): UiFindResult;
}

export function cataloguePost(registry: CommandRegistry): UiCataloguePost {
  return {
    version: UI_CATALOGUE_VERSION,
    commands: registry.list().map((d: CommandDefinition) => ({ id: d.descriptor.id, agent: d.descriptor.agent })),
  };
}

function replyForReport(correlationId: string, report: CommandReport): UiReply {
  const outcome = report.outcome;
  if (report.status === 'performed' || report.status === 'deduped') {
    const data: UiPerformResult = {
      commandId: report.commandId,
      performance: report.performance,
      steps: report.steps,
      changed: outcome !== null && outcome.ok ? outcome.changed : false,
      durationMs: report.durationMs,
      ...(outcome && outcome.ok && outcome.detail ? { detail: outcome.detail } : {}),
    };
    return { correlationId, ok: true, data };
  }
  if (outcome && !outcome.ok) return { correlationId, ok: false, code: outcome.code, error: outcome.error };
  return { correlationId, ok: false, code: 'failed', error: `Command ${report.commandId} ${report.status}` };
}

/** Answer one request. Never throws (a failure becomes a failed reply). */
export async function answerRequest(request: UiRequest, deps: GatewayClientDeps): Promise<UiReply> {
  try {
    if (request.kind === 'perform') {
      const report = await deps.bus.dispatch(request.commandId, request.args ?? {}, {
        source: 'agent',
        performance: request.performance,
        actor: request.actor ?? null,
      });
      return replyForReport(request.correlationId, report);
    }
    if (request.kind === 'view-state') return { correlationId: request.correlationId, ok: true, data: deps.viewState() };
    return { correlationId: request.correlationId, ok: true, data: deps.find(request.query ?? {}) };
  } catch (err: unknown) {
    return { correlationId: request.correlationId, ok: false, code: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

/** Post the catalogue and serve requests. Returns the disconnect. */
export function connectGateway(bridge: UiCommandsBridge, deps: GatewayClientDeps): () => void {
  const off = bridge.onRequest((request: UiRequest): void => {
    void answerRequest(request, deps).then(
      (reply: UiReply) => bridge.reply(reply),
      (err: unknown) => console.warn('[CommandGateway] reply failed:', err)
    );
  });
  void bridge.postCatalogue(cataloguePost(deps.registry)).catch((err: unknown) => console.warn('[CommandGateway] catalogue post failed:', err));
  return off;
}
