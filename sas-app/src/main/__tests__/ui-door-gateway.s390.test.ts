/**
 * @jest-environment node
 *
 * S-390 acceptance path, short of a live window: `sas ui scene select --performance narrated` is
 * `POST /api/v1/execute {action: ui_scene_select}` → the registry (its intent, the CLI's actor) → the
 * CommandGateway → `ui:command` to the window → the renderer performs it, calling the app's own (wrapped) IPC
 * handler → the reply over `ui:commandResult`. The BrowserWindow and the renderer are doubles; the HTTP door, the
 * registry, the gateway, the IPC wrappers and the intent log are real. Also: headless → ui_unavailable, and a
 * view-only command's uiEvent on the SSE stream.
 */
import http from 'http';
import net, { type AddressInfo } from 'net';
import type { IpcMainInvokeEvent } from 'electron';

const mockIpcHandlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void => {
      mockIpcHandlers.set(channel, fn);
    },
  },
}));
jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => null },
}));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: () => Promise.resolve({ onEvent: () => () => {} }),
}));

import { SASApiServer } from '../api-server';
import { ToolRegistry } from '../services/tool-registry';
import { ApiDoor } from '../services/api-door';
import { IntentLog, MemoryIntentStore } from '../services/intent-log';
import { EventStream } from '../services/event-stream';
import { DomainEventBus } from '../services/domain-event-bus';
import { CommandGateway, type GatewayWindow } from '../services/command-gateway';
import { UiEventBus } from '../services/ui-event-bus';
import { userEventOptions, userIntentHandler } from '../services/user-intent';
import { registerUiCommandHandlers } from '../ipc-handlers/ui-commands';
import { createAllUiTools } from '../tools/ui-command-tools';
import { CORE_UI_COMMANDS } from '../../shared/ui-commands/catalogue';
import { makeDomainEvent, type DomainEvent } from '../../shared/types/domain-events';
import type { UiPerformRequest, UiRequest } from '../../shared/ui-commands/protocol';

/** These tests are about the routes; who may call them (by default only the holder of this boot's token) is tested in api-server-door.s387. */
process.env.SAS_API_AUTH = 'compat';
/** Only a caller that is known may say what it is. */
const cliToken = () => ({ Authorization: `Bearer ${ApiDoor.getInstance().ensureCliToken().token}` });

interface Res { status: number; body: string; headers: http.IncomingHttpHeaders }

function request(port: number, method: string, path: string, data?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const payload = data === undefined ? undefined : JSON.stringify(data);
    const req = http.request(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}), ...headers },
    }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const WINDOW_ID = 42;
const sent: UiRequest[] = [];
const domainEvents: DomainEvent[] = [];
let windowOn = true;

/** The app's own IPC handler a scene click calls (wrapped exactly as the real ones are). */
const switchActiveScene = userIntentHandler('project-binding:switch-active-scene', async (_e: IpcMainInvokeEvent, sceneId: string) => {
  DomainEventBus.getInstance().emit(makeDomainEvent('scene:activated', { sceneId }, userEventOptions()));
  return { success: true };
});

/** The renderer double: performs `ui.scene.select` by calling the IPC handler above, then replies. */
const fakeWindow: GatewayWindow = {
  isDestroyed: () => !windowOn,
  webContents: {
    id: WINDOW_ID,
    send: (_channel: string, payload: unknown): void => {
      const req = payload as UiRequest;
      sent.push(req);
      const ev = { sender: { id: WINDOW_ID } } as unknown as IpcMainInvokeEvent;
      void (async (): Promise<void> => {
        if (req.kind === 'perform' && (req as UiPerformRequest).commandId === 'ui.scene.select') {
          await switchActiveScene(ev, (req as UiPerformRequest).args.sceneId as string);
        }
        const reply = {
          correlationId: req.correlationId,
          ok: true,
          data: { commandId: (req as UiPerformRequest).commandId, performance: (req as UiPerformRequest).performance, steps: ['Open panel', 'Select scene'], changed: true, durationMs: 640 },
        };
        await mockIpcHandlers.get('ui:commandResult')?.(ev, reply);
      })();
    },
  },
};

describe('HTTP → registry → CommandGateway → ui:command → IPC (S-390)', () => {
  let server: SASApiServer;
  let port = 0;

  beforeAll((done) => {
    IntentLog.resetForTests(new MemoryIntentStore());
    EventStream.resetForTests({ streamId: 'ui390' });
    UiEventBus.resetForTests();
    ApiDoor.resetForTests();
    CommandGateway.resetForTests();
    registerUiCommandHandlers();
    const registry = ToolRegistry.getInstance();
    registry.clear();
    for (const t of createAllUiTools()) registry.register(t);
    DomainEventBus.getInstance().subscribeAll((e: DomainEvent) => domainEvents.push(e));
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const free = (probe.address() as AddressInfo).port;
      probe.close(() => {
        process.env.SAS_API_PORT = String(free);
        server = new SASApiServer();
        server.start();
        setTimeout(() => { port = server.getPort(); done(); }, 200);
      });
    });
  });

  afterAll(() => {
    server.stop();
    delete process.env.SAS_API_PORT;
  });

  it('headless (no window): ui_unavailable through the door', async () => {
    const res = await request(port, 'POST', '/api/v1/execute', { action: 'ui_scene_select', params: { sceneId: 's1', performance: 'narrated' } }, { ...cliToken(), 'X-Provenance': 'cli' });
    const body = JSON.parse(res.body) as { data: { success: boolean; remediation?: { category: string } } };
    expect(body.data.success).toBe(false);
    expect(body.data.remediation?.category).toBe('ui_unavailable');
  });

  it('the window posts its catalogue over ui:catalogue; the command is performed and its IPC rides the ui intent', async () => {
    CommandGateway.getInstance().setWindowProvider(() => fakeWindow);
    const ev = { sender: { id: WINDOW_ID } } as unknown as IpcMainInvokeEvent;
    expect(await mockIpcHandlers.get('ui:catalogue')?.(ev, { version: 1, commands: CORE_UI_COMMANDS.map((c) => ({ id: c.id, agent: c.agent })) })).toMatchObject({ accepted: CORE_UI_COMMANDS.length });

    domainEvents.length = 0;
    const res = await request(port, 'POST', '/api/v1/execute', { action: 'ui_scene_select', params: { sceneId: 'scene-7', performance: 'narrated' } }, { ...cliToken(), 'X-Provenance': 'cli' });
    const body = JSON.parse(res.body) as { data: { success: boolean; changes: Record<string, unknown> }; intentId: string };
    expect(body.data.success).toBe(true);
    expect(body.data.changes).toMatchObject({ commandId: 'ui.scene.select', performance: 'narrated', changed: true, steps: ['Open panel', 'Select scene'], effectTool: 'scene_activate' });
    expect(sent[sent.length - 1]).toMatchObject({ kind: 'perform', commandId: 'ui.scene.select', args: { sceneId: 'scene-7' }, performance: 'narrated', intentId: body.intentId, actor: { kind: 'agent' } });

    // One intent: the ui tool's, with the CLI's actor. The IPC handler rode it (no user intent of its own).
    const intents = IntentLog.getInstance().query({});
    const last = intents[intents.length - 1];
    expect(last).toMatchObject({ intentId: body.intentId, tool: 'ui_scene_select', actor: { surface: 'cli' }, status: 'applied' });
    expect(intents.some((i) => i.tool === 'project-binding:switch-active-scene')).toBe(false);
    // The scene activation the UI made carries the CLI's provenance and the ui intent (passthrough).
    expect(domainEvents).toEqual([expect.objectContaining({ type: 'scene:activated', provenance: 'cli', intentId: body.intentId, actor: expect.objectContaining({ surface: 'cli' }) })]);
  });

  it('the same IPC handler outside a ui command is the user\'s own intent', async () => {
    domainEvents.length = 0;
    await switchActiveScene({ sender: { id: WINDOW_ID } } as unknown as IpcMainInvokeEvent, 'scene-8');
    const intents = IntentLog.getInstance().query({});
    expect(intents[intents.length - 1]).toMatchObject({ tool: 'project-binding:switch-active-scene', actor: { participantId: 'local:owner' }, eventTypes: ['scene:activated'] });
    expect(domainEvents[0]).toMatchObject({ provenance: 'user', intentId: intents[intents.length - 1].intentId });
  });

  it('a view-only command logs no intent and emits a uiEvent on the SSE stream', async () => {
    const before = IntentLog.getInstance().query({}).length;
    const res = await request(port, 'POST', '/api/v1/execute', { action: 'ui_panel_open', params: { panelId: 'scenes', performance: 'instant' } }, { ...cliToken(), 'X-Provenance': 'cli' });
    expect(JSON.parse(res.body).data.success).toBe(true);
    expect(IntentLog.getInstance().query({}).length).toBe(before);
    const replay = EventStream.getInstance().since('0').frames.filter((f) => f.channel === 'uiEvent');
    expect(replay.length).toBeGreaterThanOrEqual(1);
    expect(replay[replay.length - 1].data).toMatchObject({ type: 'ui:command-performed', commandId: 'ui.panel.open', performance: 'instant' });
  });

  it('a closed window is ui_unavailable again', async () => {
    windowOn = false;
    const res = await request(port, 'POST', '/api/v1/execute', { action: 'ui_track_mute', params: { trackId: 't1' } });
    expect(JSON.parse(res.body).data.remediation.category).toBe('ui_unavailable');
    windowOn = true;
  });
});
