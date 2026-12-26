/**
 * App-tool bridge (PluginHost ⇄ ToolRegistry) — SDK 2.18.0 contract.
 *
 * Verifies the host-services mixin threads the new options end-to-end:
 *   - `listAppTools({ includeDeferred })` reaches `ToolRegistry.listTools`
 *     (the chat-plugin's curation layer depends on it);
 *   - `listAppTools` surfaces `irreversible` on the returned descriptors;
 *   - `executeAppTool(name, params, { provenance })` forwards provenance to
 *     `ToolRegistry.execute` so domain events are stamped with the right
 *     actor; omitted provenance keeps the registry default ('system').
 */

const mockListTools = jest.fn().mockReturnValue([]);
const mockGet = jest.fn();
const mockExecute = jest.fn();

jest.mock('../tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      listTools: mockListTools,
      get: mockGet,
      execute: mockExecute,
      isReadOnly: () => false,
      reloadsUi: () => true, // S-389 follow-up: the renderer-reload gate
    }),
  },
  // S-387: executeAppTool asks whether it runs inside another execute (top level here).
  getCurrentExecuteContext: () => undefined,
}));

// Minimal stubs so PluginHostImpl can be imported without booting the engine.
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(),
  onSharedEngineEvent: jest.fn(() => () => {}),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => null },
}));
jest.mock('../debounced-project-save', () => ({
  scheduleProjectSave: jest.fn(),
}));

import { PluginHostImpl } from '../plugin-host-impl';

describe('App-tool bridge — SDK 2.18.0 options', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListTools.mockReturnValue([]);
  });

  test('listAppTools threads includeDeferred + scope to ToolRegistry.listTools', async () => {
    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    await host.listAppTools({ scope: 'scene', includeDeferred: true });
    expect(mockListTools).toHaveBeenCalledWith({ scope: 'scene', includeDeferred: true });

    await host.listAppTools();
    expect(mockListTools).toHaveBeenLastCalledWith({ scope: undefined, includeDeferred: undefined });
  });

  test('unauthorized third-party plugins are denied app-tool bridge and CLI paths (SAS-014)', async () => {
    const host = new PluginHostImpl('third-party/evil-plugin');
    expect(host.getCliPaths()).toBeNull();
    await expect(host.listAppTools()).rejects.toThrow(/not authorized/i);
    await expect(host.executeAppTool('scene_create', { name: 'Pwn' })).rejects.toThrow(/not authorized/i);
    expect(mockExecute).not.toHaveBeenCalled();
  });

  test('listAppTools surfaces irreversible on descriptors', async () => {
    mockListTools.mockReturnValue([
      {
        name: 'project_delete',
        description: 'Delete a project',
        inputSchema: { type: 'object', properties: {} },
        scope: 'project',
        irreversible: true,
      },
      {
        name: 'scene_rename',
        description: 'Rename a scene',
        inputSchema: { type: 'object', properties: {} },
        scope: 'scene',
      },
    ]);
    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    const tools = await host.listAppTools();
    expect(tools.find((t) => t.name === 'project_delete')?.irreversible).toBe(true);
    expect(tools.find((t) => t.name === 'scene_rename')?.irreversible).toBeUndefined();
  });

  test('executeAppTool forwards provenance to ToolRegistry.execute', async () => {
    mockGet.mockReturnValue({ name: 'scene_create', scope: 'project' });
    mockExecute.mockResolvedValue({ success: true, action: 'scene_create', message: 'ok' });

    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    await host.executeAppTool('scene_create', { name: 'Verse' }, { provenance: 'agent' });

    // S-387: the provenance is forwarded unchanged; the plugin rides along as the Actor.
    expect(mockExecute).toHaveBeenCalledWith(
      'scene_create',
      { name: 'Verse' },
      {
        provenance: 'agent',
        onPolicy: expect.any(Function),
        actor: { participantId: 'plugin:@signalsandsorcery/chat-panel', kind: 'agent', surface: 'plugin', verified: true },
      },
    );
  });

  test('executeAppTool passes a turn and what was asked for, cut to the length of a notice, on an open project only', async () => {
    mockGet.mockReturnValue({ name: 'scene_create', scope: 'project' });
    mockExecute.mockResolvedValue({ success: true, action: 'scene_create', message: 'ok' });
    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    const asked = (request: string) => host.executeAppTool('scene_create', {}, { provenance: 'agent', runId: 'run_1', request, askedAt: 7 });
    const passed = (): Record<string, unknown> => mockExecute.mock.calls.at(-1)[2];
    await asked('a bass');
    expect(passed()).not.toHaveProperty('coreAsked');
    const { setCurrentCoreProject } = await import('../core-project-state');
    const { coreState } = await import('./fixtures/core-s4-fake-core');
    setCurrentCoreProject(coreState());
    try {
      await asked('make a bass\n  and a pad');
      expect(passed()).toMatchObject({ coreAsked: { request: 'make a bass and a pad', at: 7 }, actor: { runId: 'run_1' } });
      await asked('x'.repeat(500));
      expect(passed().coreAsked).toEqual({ request: `${'x'.repeat(59)}…`, at: 7 });
      await host.executeAppTool('scene_create', {}, { provenance: 'agent', runId: 'not a run', request: 'a bass' });
      expect(passed()).not.toHaveProperty('coreAsked');
    } finally {
      setCurrentCoreProject(null);
    }
  });

  test('executeAppTool without provenance keeps the registry default provenance (system) and names the plugin', async () => {
    mockGet.mockReturnValue({ name: 'scene_create', scope: 'project' });
    mockExecute.mockResolvedValue({ success: true, action: 'scene_create', message: 'ok' });

    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    await host.executeAppTool('scene_create', { name: 'Verse' });

    // S-387: no provenance → the plugin as a system-kind Actor, whose legacy provenance is 'system' (the old default).
    expect(mockExecute).toHaveBeenCalledWith('scene_create', { name: 'Verse' }, {
      onPolicy: expect.any(Function),
      actor: { participantId: 'plugin:@signalsandsorcery/chat-panel', kind: 'system', surface: 'plugin', verified: true },
    });
  });

  test('executeAppTool maps the OperationResult onto the bridge result shape', async () => {
    mockGet.mockReturnValue({ name: 'dsl_list_tracks', scope: 'scene' });
    const op = {
      success: true,
      action: 'dsl_list_tracks',
      message: '3 tracks',
      changes: { tracks: [1, 2, 3] },
    };
    mockExecute.mockResolvedValue(op);

    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    const res = await host.executeAppTool('dsl_list_tracks', {});

    expect(res.success).toBe(true);
    expect(res.action).toBe('dsl_list_tracks');
    expect(res.message).toBe('3 tracks');
    // Full OperationResult rides on `data` — the chat plugin reads
    // remediation/clarification/nextSteps from here.
    expect(res.data).toBe(op);
  });

  test('executeAppTool on unknown tool returns a structured failure', async () => {
    mockGet.mockReturnValue(undefined);
    const host = new PluginHostImpl('@signalsandsorcery/chat-panel');
    const res = await host.executeAppTool('nope_tool', {});
    expect(res.success).toBe(false);
    expect(res.error).toContain('not registered');
    expect(mockExecute).not.toHaveBeenCalled();
  });
});
