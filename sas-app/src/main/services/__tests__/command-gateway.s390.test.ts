/**
 * @jest-environment node
 *
 * S-390: the CommandGateway — a `ui.*` command performed by the renderer over `ui:command`, correlated by id and
 * bounded by a timeout; headless / no window / no catalogue → remediation `ui_unavailable`; one command at a time per
 * window; the in-flight command's execute context is lent to that window's IPC (passthrough); a command with no
 * registry-tool effect emits a uiEvent.
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { CommandGateway, UI_COMMAND_CHANNEL, type GatewayWindow } from '../command-gateway';
import { runInExecuteContext, type ExecuteAsyncContext } from '../execute-context';
import { activeUiCommandFor, clearActiveUiCommandsForTests } from '../ui-command-context';
import { UiEventBus, type UiEvent } from '../ui-event-bus';
import { EventStream } from '../event-stream';
import type { UiPerformRequest, UiReply, UiRequest } from '../../../shared/ui-commands/protocol';
import { CORE_UI_COMMANDS } from '../../../shared/ui-commands/catalogue';

const AGENT_CTX: ExecuteAsyncContext = {
  provenance: 'cli',
  actor: { participantId: 'door:tok1', kind: 'agent', surface: 'cli', verified: true },
  intentId: 'int_test',
};

interface FakeWindow extends GatewayWindow {
  sent: UiRequest[];
  destroyed: boolean;
  /** How the fake renderer answers (null = never). */
  answer: ((req: UiRequest) => UiReply | null) | null;
}

let gateway: CommandGateway;

function fakeWindow(id: number): FakeWindow {
  const win: FakeWindow = {
    sent: [],
    destroyed: false,
    answer: (req: UiRequest): UiReply => ({
      correlationId: req.correlationId,
      ok: true,
      data: { commandId: (req as UiPerformRequest).commandId, performance: (req as UiPerformRequest).performance, steps: ['a'], changed: true, durationMs: 5 },
    }),
    isDestroyed: () => win.destroyed,
    webContents: {
      id,
      send: (channel: string, payload: unknown): void => {
        expect(channel).toBe(UI_COMMAND_CHANNEL);
        const req = payload as UiRequest;
        win.sent.push(req);
        const reply = win.answer?.(req) ?? null;
        if (reply) setTimeout(() => gateway.handleReply(id, reply), 1);
      },
    },
  };
  return win;
}

function catalogue(): { version: number; commands: Array<{ id: string; agent: boolean }> } {
  return { version: 1, commands: CORE_UI_COMMANDS.map((c) => ({ id: c.id, agent: c.agent })) };
}

beforeEach(() => {
  gateway = CommandGateway.resetForTests();
  UiEventBus.resetForTests();
  EventStream.resetForTests();
  clearActiveUiCommandsForTests();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('CommandGateway availability → ui_unavailable', () => {
  it('no window provider (headless)', async () => {
    const r = await runInExecuteContext(AGENT_CTX, () => gateway.perform('ui.scene.select', { sceneId: 's1' }, 'narrated', { logsIntent: true }));
    expect(r).toMatchObject({ success: false, error: 'ui_unavailable', remediation: { category: 'ui_unavailable' } });
    expect(r.remediation?.reason).toMatch(/headless/);
  });

  it('a destroyed window, and a window whose renderer has not posted its catalogue', async () => {
    const win = fakeWindow(7);
    gateway.setWindowProvider(() => win);
    const noCatalogue = await gateway.perform('ui.scene.select', { sceneId: 's1' }, 'instant', { logsIntent: true });
    expect(noCatalogue.remediation).toMatchObject({ category: 'ui_unavailable', reason: expect.stringMatching(/catalogue/) });
    gateway.acceptCatalogue(7, catalogue());
    win.destroyed = true;
    const closed = await gateway.perform('ui.scene.select', { sceneId: 's1' }, 'instant', { logsIntent: true });
    expect(closed.remediation).toMatchObject({ category: 'ui_unavailable', reason: expect.stringMatching(/closed/) });
    expect(win.sent).toHaveLength(0);
  });

  it('a command the posted catalogue lacks', async () => {
    const win = fakeWindow(7);
    gateway.setWindowProvider(() => win);
    gateway.acceptCatalogue(7, { version: 1, commands: [{ id: 'ui.panel.open', agent: true }] });
    const r = await gateway.perform('ui.scene.select', { sceneId: 's1' }, 'instant', { logsIntent: true });
    expect(r.remediation).toMatchObject({ category: 'ui_unavailable' });
  });

  it('invalid args never reach the renderer', async () => {
    const win = fakeWindow(7);
    gateway.setWindowProvider(() => win);
    gateway.acceptCatalogue(7, catalogue());
    const r = await gateway.perform('ui.track.fader.set', { trackId: 't', value: 3 }, 'instant', { logsIntent: true });
    expect(r).toMatchObject({ success: false, remediation: { category: 'validation_failed' } });
    expect(win.sent).toHaveLength(0);
  });

  it('acceptCatalogue drops malformed entries', () => {
    expect(gateway.acceptCatalogue(3, { version: 2, commands: [{ id: 'ui.a.b', agent: true }, { id: 5 }, 'x'] })).toEqual({ accepted: 1, agentCommands: ['ui.a.b'] });
    expect(gateway.acceptCatalogue(3, null)).toEqual({ accepted: 0, agentCommands: [] });
  });
});

describe('CommandGateway perform', () => {
  let win: FakeWindow;
  beforeEach(() => {
    win = fakeWindow(11);
    gateway.setWindowProvider(() => win);
    gateway.acceptCatalogue(11, catalogue());
  });

  it('sends a correlated perform request and returns the renderer\'s result', async () => {
    const r = await runInExecuteContext(AGENT_CTX, () => gateway.perform('ui.scene.select', { sceneId: 's1' }, 'narrated', { logsIntent: true }));
    expect(win.sent).toHaveLength(1);
    expect(win.sent[0]).toEqual({
      kind: 'perform',
      commandId: 'ui.scene.select',
      args: { sceneId: 's1' },
      performance: 'narrated',
      actor: { participantId: 'door:tok1', kind: 'agent' },
      intentId: 'int_test',
      correlationId: expect.stringMatching(/^uic_/),
    });
    expect(r).toMatchObject({
      success: true,
      action: 'ui_scene_select',
      changes: { commandId: 'ui.scene.select', performance: 'narrated', changed: true, steps: ['a'], effectTool: 'scene_activate' },
    });
    expect(gateway.pendingCount()).toBe(0);
  });

  it('a reply from another window or with an unknown id is ignored', async () => {
    win.answer = null;
    const p = gateway.perform('ui.panel.open', { panelId: 'p' }, 'instant', { logsIntent: false });
    await new Promise((r) => setTimeout(r, 2));
    const id = win.sent[0].correlationId;
    const ok: UiReply = { correlationId: id, ok: true, data: { commandId: 'ui.panel.open', performance: 'instant', steps: [], changed: true, durationMs: 1 } };
    expect(gateway.handleReply(99, ok)).toBe(false);
    expect(gateway.handleReply(11, { ...ok, correlationId: 'uic_nope' })).toBe(false);
    expect(gateway.handleReply(11, ok)).toBe(true);
    expect(gateway.handleReply(11, ok)).toBe(false); // late duplicate
    expect((await p).success).toBe(true);
  });

  it('times out with "maybe applied" remediation when the renderer never answers', async () => {
    jest.useFakeTimers();
    win.answer = null;
    const p = gateway.perform('ui.scene.select', { sceneId: 's1' }, 'instant', { logsIntent: true });
    await Promise.resolve();
    jest.advanceTimersByTime(CORE_UI_COMMANDS.find((c) => c.id === 'ui.scene.select')!.timeoutMs + 1);
    const r = await p;
    expect(r).toMatchObject({ success: false, error: 'failed', remediation: { category: 'unknown', fix: expect.stringMatching(/ui_view_state/) } });
    expect(gateway.pendingCount()).toBe(0);
  });

  it('maps renderer failures to remediation categories', async () => {
    win.answer = (req: UiRequest): UiReply => ({ correlationId: req.correlationId, ok: false, code: 'not_found', error: 'No row' });
    const track = await gateway.perform('ui.track.mute', { trackId: 't1' }, 'instant', { logsIntent: true });
    expect(track.remediation?.category).toBe('track_not_found');
    win.answer = (req: UiRequest): UiReply => ({ correlationId: req.correlationId, ok: false, code: 'target_unavailable', error: 'no Compose' });
    const target = await gateway.perform('ui.panel.open', { panelId: 'p' }, 'instant', { logsIntent: false });
    expect(target.remediation?.category).toBe('ui_unavailable');
  });

  it('lends the command\'s execute context to the window while it is in flight (IPC passthrough)', async () => {
    let during: ExecuteAsyncContext | undefined;
    win.answer = (req: UiRequest): UiReply => {
      during = activeUiCommandFor(11);
      return { correlationId: req.correlationId, ok: true, data: { commandId: 'ui.track.mute', performance: 'instant', steps: [], changed: true, durationMs: 1 } };
    };
    await runInExecuteContext(AGENT_CTX, () => gateway.perform('ui.track.mute', { trackId: 't1' }, 'instant', { logsIntent: true }));
    expect(during).toEqual({ ...AGENT_CTX, viaUi: true });
    expect(activeUiCommandFor(11)).toBeUndefined();
  });

  it('performs one command at a time per window', async () => {
    const order: string[] = [];
    win.answer = (req: UiRequest): UiReply | null => {
      order.push(`send:${(req as UiPerformRequest).commandId}`);
      setTimeout(() => {
        order.push(`reply:${(req as UiPerformRequest).commandId}`);
        gateway.handleReply(11, { correlationId: req.correlationId, ok: true, data: { commandId: 'x', performance: 'instant', steps: [], changed: true, durationMs: 1 } });
      }, 5);
      return null;
    };
    await Promise.all([
      gateway.perform('ui.panel.open', { panelId: 'a' }, 'instant', { logsIntent: false }),
      gateway.perform('ui.panel.close', { panelId: 'a' }, 'instant', { logsIntent: false }),
    ]);
    expect(order).toEqual(['send:ui.panel.open', 'reply:ui.panel.open', 'send:ui.panel.close', 'reply:ui.panel.close']);
  });

  it('a command with no tool effect emits a uiEvent (with the actor and a stream seq); an effect command does not', async () => {
    const events: UiEvent[] = [];
    UiEventBus.getInstance().subscribe((e: UiEvent) => events.push(e));
    await runInExecuteContext(AGENT_CTX, () => gateway.perform('ui.panel.open', { panelId: 'p' }, 'narrated', { logsIntent: false }));
    await runInExecuteContext(AGENT_CTX, () => gateway.perform('ui.track.mute', { trackId: 't' }, 'narrated', { logsIntent: true }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'ui:command-performed',
      commandId: 'ui.panel.open',
      args: { panelId: 'p' },
      performance: 'narrated',
      changed: true,
      actor: AGENT_CTX.actor,
      seq: expect.any(Number),
    });
    expect(events[0].intentId).toBeUndefined(); // a view-only command logs no intent
  });

  it('queries: view state and find', async () => {
    win.answer = (req: UiRequest): UiReply => ({ correlationId: req.correlationId, ok: true, data: req.kind === 'view-state' ? { page: 'workstation' } : { matches: [], truncated: false } });
    expect(await gateway.query('view-state', 'ui_view_state')).toMatchObject({ success: true, changes: { page: 'workstation' } });
    expect(await gateway.query('find', 'ui_find', { testId: 'x' })).toMatchObject({ success: true, changes: { matches: [] } });
    expect(win.sent.map((r) => r.kind)).toEqual(['view-state', 'find']);
  });
});
