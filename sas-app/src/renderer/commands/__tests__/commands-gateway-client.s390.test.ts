/**
 * @jest-environment jsdom
 *
 * S-390: the renderer end of the CommandGateway — the catalogue it posts on boot, and each `ui:command` answered
 * with a correlated reply (perform through the bus as the agent; view state; find); failures become failed
 * replies, never throws.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import type { UiCommandDescriptor } from '../../../shared/ui-commands/catalogue';
import type { UiCataloguePost, UiReply, UiRequest } from '../../../shared/ui-commands/protocol';
import { CommandBus } from '../bus';
import { answerRequest, cataloguePost, connectGateway, UI_CATALOGUE_VERSION, type UiCommandsBridge } from '../gateway-client';
import { Navigator } from '../navigation';
import { createInstantPerformer, createNarratedPerformer } from '../performers';
import { CommandRegistry, TargetRegistry } from '../registry';
import { CursorStore } from '../cursor';
import type { CommandContext, CommandOutcome } from '../types';

function descriptor(id: string, agent: boolean): UiCommandDescriptor {
  return { id, title: id, description: id, args: { type: 'object', properties: {} }, requires: [], effect: null, undo: { kind: 'view-only' }, narration: id, agent, timeoutMs: 1000 };
}

let registry: CommandRegistry;
let bus: CommandBus;
let lastActor: unknown;

beforeEach(() => {
  registry = new CommandRegistry();
  registry.register({
    descriptor: descriptor('ui.test.ok', true),
    perform: async (ctx: CommandContext): Promise<CommandOutcome> => {
      lastActor = ctx.actor;
      await ctx.stage.step('do it', null);
      return { ok: true, changed: true, detail: { source: ctx.source, performance: ctx.performance } };
    },
  });
  registry.register({ descriptor: descriptor('ui.test.missing', true), perform: async () => ({ ok: false, code: 'not_found', error: 'gone' }) });
  registry.register({ descriptor: descriptor('ui.local.only', false), perform: async () => ({ ok: true, changed: false }) });
  const targets = new TargetRegistry();
  bus = new CommandBus({
    registry,
    targets,
    navigator: new Navigator({ targets, doc: document, sleep: async () => undefined, now: () => 0, emitReveal: () => undefined, focusTrack: () => undefined }),
    performers: { instant: createInstantPerformer(), narrated: createNarratedPerformer(new CursorStore(), { sleep: async () => undefined }) },
    doc: document,
    now: () => 0,
  });
});

const deps = (): Parameters<typeof answerRequest>[1] => ({
  bus,
  registry,
  viewState: () => ({ page: 'workstation' }) as never,
  find: (q) => ({ matches: [], truncated: false, viewport: { width: 1, height: 1 }, q }) as never,
});

describe('gateway client', () => {
  it('posts every command with its agent flag', () => {
    expect(cataloguePost(registry)).toEqual({
      version: UI_CATALOGUE_VERSION,
      commands: [
        { id: 'ui.test.ok', agent: true },
        { id: 'ui.test.missing', agent: true },
        { id: 'ui.local.only', agent: false },
      ],
    });
  });

  it('a perform request runs through the bus as the agent and replies with the same correlation id', async () => {
    const reply = await answerRequest(
      { correlationId: 'c1', kind: 'perform', commandId: 'ui.test.ok', args: {}, performance: 'narrated', actor: { participantId: 'door:x', kind: 'agent' } },
      deps()
    );
    expect(reply).toEqual({
      correlationId: 'c1',
      ok: true,
      data: { commandId: 'ui.test.ok', performance: 'narrated', steps: ['do it'], changed: true, durationMs: 0, detail: { source: 'agent', performance: 'narrated' } },
    });
    expect(lastActor).toEqual({ participantId: 'door:x', kind: 'agent' });
  });

  it('failures and unknown commands become failed replies', async () => {
    expect(await answerRequest({ correlationId: 'c2', kind: 'perform', commandId: 'ui.test.missing', args: {}, performance: 'instant' }, deps())).toEqual({
      correlationId: 'c2',
      ok: false,
      code: 'not_found',
      error: 'gone',
    });
    expect(await answerRequest({ correlationId: 'c3', kind: 'perform', commandId: 'ui.no.such', args: {}, performance: 'instant' }, deps())).toMatchObject({
      correlationId: 'c3',
      ok: false,
      code: 'unknown_command',
    });
    const throwing = { ...deps(), viewState: (): never => { throw new Error('dom gone'); } };
    expect(await answerRequest({ correlationId: 'c4', kind: 'view-state' }, throwing)).toEqual({ correlationId: 'c4', ok: false, code: 'failed', error: 'dom gone' });
  });

  it('view-state and find', async () => {
    expect(await answerRequest({ correlationId: 'v', kind: 'view-state' }, deps())).toEqual({ correlationId: 'v', ok: true, data: { page: 'workstation' } });
    expect(await answerRequest({ correlationId: 'f', kind: 'find', query: { testId: 'x' } }, deps())).toMatchObject({ correlationId: 'f', ok: true, data: { q: { testId: 'x' } } });
  });

  it('connectGateway posts the catalogue, answers each request over the bridge, and disconnects', async () => {
    const replies: UiReply[] = [];
    const posted: UiCataloguePost[] = [];
    let listener: ((r: UiRequest) => void) | null = null;
    const bridge: UiCommandsBridge = {
      postCatalogue: async (p: UiCataloguePost) => {
        posted.push(p);
      },
      onRequest: (cb: (r: UiRequest) => void) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
      reply: async (r: UiReply) => {
        replies.push(r);
      },
    };
    const off = connectGateway(bridge, deps());
    expect(posted).toHaveLength(1);
    listener!({ correlationId: 'z', kind: 'view-state' });
    await new Promise((r) => setTimeout(r, 0));
    expect(replies).toEqual([{ correlationId: 'z', ok: true, data: { page: 'workstation' } }]);
    off();
    expect(listener).toBeNull();
  });
});
