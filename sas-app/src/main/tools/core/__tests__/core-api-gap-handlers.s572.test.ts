/**
 * @jest-environment node
 *
 * S-572 (Steve, D-475: "EVERY UI feature should be able to be controlled via an API"): the trial's UI actions that
 * had no API on a core project, through the registry (the HTTP / MCP / CLI door):
 *   - project_save / project_save_as run the project menu's Save / Save As (saveCoreProject / saveCoreProjectAs);
 *   - fx_list_plugins / fx_add_plugin / fx_set_bypass / fx_move_plugin / fx_remove_plugin run the OWNING panel's host
 *     methods through the plugin host's invoke chain (the panel's FX section's path); an unowned track is refused;
 *   - dsl_bus_inspect / dsl_bus_set_fx run the panel's bus host methods on the active scene; `clear` is refused.
 * The legacy handlers must never run; the legacy engine and the music DB are never touched.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/plugin-scan-cache', () => {
  const valhalla = { pluginId: 'VST3-ValhallaRoom-2b3c4d5e-6f7a8b9c', name: 'ValhallaRoom', manufacturer: 'Valhalla DSP', type: 'vst3', category: 'Fx' };
  const surge = { pluginId: 'Surge XT', name: 'Surge XT', manufacturer: 'Surge Synth Team', type: 'vst3', category: 'Instrument' };
  return {
    pluginScanCache: {
      getInstrumentByPluginId: jest.fn(async (id: unknown) => (id === 'Surge XT' ? surge : undefined)),
      getInstrumentByName: jest.fn(async () => undefined),
      getByClassId: jest.fn(async () => undefined),
      getInstrumentPluginIdSet: jest.fn(async () => new Set(['Surge XT'])),
      getFxPluginIdSet: jest.fn(async () => new Set([valhalla.pluginId])),
      getFxByPluginId: jest.fn(async (id: unknown) => (id === valhalla.pluginId ? valhalla : undefined)),
      getAvailableFx: jest.fn(async () => [valhalla]),
    },
  };
});
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
const mockSave = jest.fn<() => Promise<Record<string, unknown>>>();
const mockSaveAs = jest.fn<(p: string, opts?: { replace?: boolean }) => Promise<Record<string, unknown>>>();
const mockExport = jest.fn<(p: string) => Promise<Record<string, unknown>>>();
jest.mock('../../../services/core-project-session', () => ({
  saveCoreProject: () => mockSave(),
  saveCoreProjectAs: (p: string, opts?: { replace?: boolean }) => (opts === undefined ? mockSaveAs(p) : mockSaveAs(p, opts)),
  exportCoreProject: (p: string) => mockExport(p),
}));
const mockExportFile = jest.fn<(p: string) => Promise<Record<string, unknown>>>();
jest.mock('../../../services/project-archive', () => ({ exportProjectArchive: (p: string) => mockExportFile(p) }));
/** The plugin host's invoke chain, reduced to its core dispatch (the host's own as-is reads answered here). */
/** Every invoke's (pluginId, method, sceneId): a sceneId repoints the panels' active scene in the real chain. */
const mockInvokes: Array<{ pluginId: string; method: string; sceneId: string | null | undefined }> = [];
jest.mock('../../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: string | null | undefined): Promise<unknown> => {
    mockInvokes.push({ pluginId, method, sceneId });
    const { dispatchCoreHostMethod } = jest.requireActual('../../../services/core-host-methods') as typeof import('../../../services/core-host-methods');
    const { PROJECT_REF_ID, IDS: ids } = jest.requireActual('../../../services/__tests__/fixtures/core-s3-transcripts') as typeof import('../../../services/__tests__/fixtures/core-s3-transcripts');
    const p = dispatchCoreHostMethod({ pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : ids.verse, projectRef: PROJECT_REF_ID }, method, args);
    if (p !== null) return p;
    if (method === 'getAvailableFx') {
      const { pluginScanCache } = jest.requireMock('../../../services/plugin-scan-cache') as { pluginScanCache: { getAvailableFx: () => Promise<unknown> } };
      return pluginScanCache.getAvailableFx();
    }
    throw new Error(`as-is host method ${method} is not served in this test`);
  },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { findCoreScene, findCoreTrack } from '../../../services/core-document';
import { CORE_ROUTED_TOOLS, CORE_ROUTED_READS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { CORE_API_GAP_TOOL_HANDLERS, unsafeSaveAsTarget } from '../core-api-gap-handlers';
import { dispatchCoreHostMethod } from '../../../services/core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../services/core-plugin-hosting';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { FakeHostingCore, VALHALLA_CLASS, VALHALLA_ID } from '../../../services/__tests__/fixtures/core-hosting-fake';
import { IDS, PROJECT_REF_ID } from '../../../services/__tests__/fixtures/core-s3-transcripts';

const DRUM = '@signalsandsorcery/drum-generator';
const GAP_TOOLS = Object.keys(CORE_API_GAP_TOOL_HANDLERS);

let fake: FakeHostingCore;
const registry = ToolRegistry.getInstance();

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const track = (id: string) => findCoreTrack(activeCoreDocument()!.doc.project, id)!.track;
const verse = () => findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  fake = new FakeHostingCore();
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
  _resetCoreHostingForTests();
  mockSave.mockReset();
  mockSaveAs.mockReset();
  mockInvokes.length = 0;
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  registry.clear();
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('every new API is core-routed with a core handler; the reads run on a read-only document', () => {
    for (const name of GAP_TOOLS) {
      expect([name, classifyToolForCore(name)]).toEqual([name, { core: 'native', route: 'core' }]);
      expect(CORE_TOOL_HANDLERS[name]).toBe(CORE_API_GAP_TOOL_HANDLERS[name]);
    }
    expect(CORE_ROUTED_READS.has('fx_list_plugins')).toBe(true);
    expect(CORE_ROUTED_READS.has('dsl_bus_inspect')).toBe(true);
  });
});

describe('project_save / project_save_as', () => {
  it.each(['during write', 'before relay', 'after reopen', 'unchanged'])(
    'registry Save preserves edits and still notifies subscribers: %s', async when => {
      const dirty = await import('../../../services/document-dirty-service');
      dirty.__resetDocumentDirtyForTesting();
      dirty.initDocumentDirtyTracking();
      try {
        dirty.markDocumentDirty(PROJECT_REF_ID);
        mockSave.mockImplementationOnce(async () => {
          const mark = dirty.documentSaveMark();
          if (when === 'during write') dirty.markDocumentDirty();
          expect(dirty.markDocumentSaved(mark)).toBe(when !== 'during write');
          if (when === 'before relay') dirty.markDocumentDirty();
          return { success: true, projectId: PROJECT_REF_ID, filePath: '/m/A.sasproject' };
        });
        const result = await run('project_save');
        expect(result.success).toBe(true);
        expect(result.events).toMatchObject([{ type: 'project:saved', payload: { projectId: PROJECT_REF_ID } }]);
        if (when === 'after reopen') {
          dirty.markDocumentClean(PROJECT_REF_ID);
          dirty.markDocumentDirty();
          dirty.handleDomainEvent(result.events![0]);
        }
        expect(dirty.isDocumentDirty()).toBe(when !== 'unchanged');
      } finally {
        dirty.__resetDocumentDirtyForTesting();
      }
    }
  );

  it('registry Save As reports the copy without clearing an edit made after adoption', async () => {
    const dirty = await import('../../../services/document-dirty-service');
    dirty.__resetDocumentDirtyForTesting();
    dirty.initDocumentDirtyTracking();
    try {
      mockSaveAs.mockImplementationOnce(async filePath => {
        dirty.markDocumentClean('core:' + filePath);
        dirty.markDocumentDirty();
        return { success: true, projectId: 'core:' + filePath, filePath };
      });
      const result = await run('project_save_as', { outputPath: '/m/Copy' });
      expect(result.events).toMatchObject([{ type: 'project:saved' }]);
      expect(dirty.isDocumentDirty()).toBe(true);
    } finally {
      dirty.__resetDocumentDirtyForTesting();
    }
  });

  it('keeps the clean transition for an ordinary save notification without a session mark', async () => {
    const dirty = await import('../../../services/document-dirty-service');
    dirty.__resetDocumentDirtyForTesting();
    try {
      dirty.markDocumentDirty('legacy');
      dirty.handleDomainEvent({ type: 'project:saved', payload: { projectId: 'legacy' } });
      expect(dirty.isDocumentDirty()).toBe(false);
    } finally {
      dirty.__resetDocumentDirtyForTesting();
    }
  });

  it('run the menu\'s Save and Save As (a path, .sasproject appended; ~ expanded); a refusal keeps its words', async () => {
    mockSave.mockResolvedValueOnce({ success: true, projectId: 'core:/m/A.sasproject', filePath: '/m/A.sasproject' });
    const s = await run('project_save');
    expect(s).toMatchObject({ success: true, changes: { filePath: '/m/A.sasproject', nothingToSave: false } });
    mockSave.mockResolvedValueOnce({ success: false, errorCode: 'READ_ONLY', error: "This project can't be saved: it is read-only (a write failed: x). Use Save As… to write a copy." });
    const ro = await run('project_save');
    expect(ro).toMatchObject({ success: false, error: 'READ_ONLY', message: expect.stringMatching(/^This project can't be saved/) });
    mockSaveAs.mockImplementation(async (p: string) => ({ success: true, projectId: `core:${p}`, filePath: p }));
    const as = await run('project_save_as', { outputPath: '/m/Copy' });
    expect(mockSaveAs).toHaveBeenCalledWith(path.resolve('/m/Copy.sasproject'));
    expect(as).toMatchObject({ success: true, changes: { filePath: path.resolve('/m/Copy.sasproject') } });
    expect((await run('project_save_as', { outputPath: '  ' })).success).toBe(false);
    expect(mockSaveAs).toHaveBeenCalledTimes(1);
  });
});

describe('#233 item 10: save warnings reach API and MCP callers unchanged (D-499)', () => {
  const PENDING = { code: 'SAVE_EDITS_PENDING', retryable: true, slotId: 's1', message: 'The saved state of plugin slot s1 does not include its latest parameter edits; play the scene for a moment, or save again' };
  it('project_save_as replace: only the boolean true reaches the session, and the answer says what was replaced', async () => {
    const target = path.resolve('/m/Song.sasproject');
    mockSaveAs.mockReset();
    mockSaveAs.mockResolvedValue({ success: true, projectId: 'core:' + target, filePath: target, replaced: true });
    const replaced = await run('project_save_as', { outputPath: '/m/Song', replace: true });
    expect(mockSaveAs.mock.calls).toEqual([[target, { replace: true }]]);
    expect(replaced).toMatchObject({ success: true, message: `Replaced the project at ${target}; it is the open project now.`, changes: { filePath: target, replaced: true } });
    // Absent or false: the old call, argument for argument, and no `replaced` in the answer.
    mockSaveAs.mockReset();
    mockSaveAs.mockResolvedValue({ success: true, projectId: 'core:' + target, filePath: target });
    for (const params of [{ outputPath: '/m/Song' }, { outputPath: '/m/Song', replace: false }]) {
      const plain = await run('project_save_as', params);
      expect(plain).toMatchObject({ success: true, message: `Saved a copy at ${target}; it is the open project now.` });
      expect((plain.changes as Record<string, unknown>).replaced).toBeUndefined();
    }
    expect(mockSaveAs.mock.calls).toEqual([[target], [target]]);
    // The extension in any ASCII case is the extension: nothing is appended, with or without replace.
    for (const file of ['Song.SASPROJECT', 'Song.SasProject']) {
      const cased = path.resolve('/m', file);
      mockSaveAs.mockReset();
      mockSaveAs.mockResolvedValue({ success: true, projectId: 'core:' + cased, filePath: cased, replaced: true });
      expect(await run('project_save_as', { outputPath: cased })).toMatchObject({ success: true, changes: { filePath: cased } });
      expect(await run('project_save_as', { outputPath: cased, replace: true })).toMatchObject({ success: true, changes: { filePath: cased, replaced: true } });
      expect(mockSaveAs.mock.calls).toEqual([[cased], [cased, { replace: true }]]);
    }
    // The command line's spelling (`-p replace=true`): the registry reads the text "true" as the boolean.
    mockSaveAs.mockReset();
    mockSaveAs.mockResolvedValue({ success: true, projectId: 'core:' + target, filePath: target });
    await run('project_save_as', { outputPath: '/m/Song', replace: 'true' });
    expect(mockSaveAs.mock.calls).toEqual([[target, { replace: true }]]);
    // Anything else is refused, never read as a yes: the session is not called.
    mockSaveAs.mockReset();
    for (const replace of ['yes', 'TRUE', 1, null, {}, ['true']]) {
      expect(await run('project_save_as', { outputPath: '/m/Song', replace })).toMatchObject({ success: false, error: 'invalid_replace' });
    }
    expect(mockSaveAs).not.toHaveBeenCalled();
  });

  it('project_save_as onto an existing project without replace: the refusal says how to replace it', async () => {
    mockSaveAs.mockReset();
    mockSaveAs.mockResolvedValue({ success: false, errorCode: 'SAVE_AS_EXISTS', error: 'A project with that name already exists there.' });
    const refused = await run('project_save_as', { outputPath: '/m/Song' });
    expect(refused).toMatchObject({ success: false, error: 'SAVE_AS_EXISTS', message: 'A project with that name already exists there.' });
    expect(JSON.stringify(refused)).toContain('pass replace=true to replace the project that is there');
    const again = await run('project_save_as', { outputPath: '/m/Song', replace: true });
    expect(JSON.stringify(again)).not.toContain('pass replace=true');
  });

  it('project_save_as with files gone: named in changes, saved without them only on leaveOut=true, and said', async () => {
    const missing = [{ file: 'audio/a.wav', scene: 'Verse', track: 'Keys', clip: 'c1' }];
    mockSaveAs.mockReset();
    mockSaveAs.mockResolvedValueOnce({ success: false, errorCode: 'SAVE_AS_SOUNDS_MISSING', error: 'Nothing was saved: 1 file …', missing });
    const refused = await run('project_save_as', { outputPath: '/m/Song' });
    expect(refused).toMatchObject({ success: false, error: 'SAVE_AS_SOUNDS_MISSING', changes: { missing } });
    expect(JSON.stringify(refused)).toContain('leaveOut=true');
    expect(await run('project_save_as', { outputPath: '/m/Song', leaveOut: 'yes' })).toMatchObject({ success: false, error: 'invalid_leave_out' });
    expect(mockSaveAs).toHaveBeenCalledTimes(1);
    mockSaveAs.mockResolvedValueOnce({ success: true, projectId: 'core:/m/Song.sasproject', filePath: '/m/Song.sasproject', fromSession: true, leftOut: missing });
    const saved = await run('project_save_as', { outputPath: '/m/Song', leaveOut: true });
    expect(mockSaveAs.mock.calls[1]).toEqual([path.resolve('/m/Song.sasproject'), { leaveOut: true }]);
    expect(saved).toMatchObject({ success: true, changes: { fromSession: true, leftOut: missing }, message: expect.stringContaining('Left out, because the files are gone: an audio clip on "Keys"') });
    mockSaveAs.mockResolvedValueOnce({ success: false, errorCode: 'FILE_HELD', error: 'Nothing was saved: another program …', retryable: true });
    expect(await run('project_save_as', { outputPath: '/m/Song' })).toMatchObject({ remediation: { retryable: true } });
  });

  it('project_save and project_save_as carry the warnings in changes and say them in the message', async () => {
    mockSave.mockResolvedValueOnce({ success: true, projectId: 'core:/m/A.sasproject', filePath: '/m/A.sasproject', warnings: [PENDING] });
    const s = await run('project_save');
    expect(s).toMatchObject({ success: true, changes: { warnings: [PENDING] } });
    expect(s.message).toMatch(/play the scene for a moment, or save again/);
    mockSaveAs.mockResolvedValueOnce({ success: true, projectId: 'core:/m/B.sasproject', filePath: '/m/B.sasproject', warnings: [PENDING] });
    const as = await run('project_save_as', { outputPath: '/m/B' });
    expect(as).toMatchObject({ success: true, changes: { warnings: [PENDING] } });
    mockSave.mockResolvedValueOnce({ success: true, projectId: 'core:/m/A.sasproject', filePath: '/m/A.sasproject' });
    const clean = await run('project_save');
    expect(clean).toMatchObject({ success: true, changes: { warnings: [] } });
    expect(clean.message).not.toMatch(/Warning/);
  });
});

describe('#233 item 10 follow-up: project_export on a core project runs the core\'s project.export', () => {
  const PENDING = { code: 'SAVE_EDITS_PENDING', retryable: true, slotId: 's1', message: 'The saved state of plugin slot s1 does not include its latest parameter edits; play the scene for a moment, or save again' };
  it('exports to the path (.sasproject appended), carries the warnings, and refuses freeze', async () => {
    mockExport.mockReset();
    mockExport.mockResolvedValueOnce({ success: true, projectId: 'core:/m/A.sasproject', filePath: '/m/Backup.sasproject', warnings: [PENDING] });
    const e = await run('project_export', { outputPath: '/m/Backup' });
    expect(mockExport).toHaveBeenCalledWith(path.resolve('/m/Backup.sasproject'));
    expect(e).toMatchObject({ success: true, changes: { filePath: '/m/Backup.sasproject', frozen: false, warnings: [PENDING] } });
    expect(e.message).toMatch(/play the scene for a moment, or save again/);
    expect(await run('project_export', { outputPath: '/m/Backup', freeze: true })).toMatchObject({ success: false, error: 'freeze_unsupported' });
    expect(await run('project_export', { outputPath: ' ' })).toMatchObject({ success: false, error: 'missing_output_path' });
    expect(mockExport).toHaveBeenCalledTimes(1);
  });
});

it('project_export: a name that ends in .zip writes one file, and says what is not in it', async () => {
  mockExport.mockReset();
  mockExportFile.mockResolvedValueOnce({ success: true, filePath: path.resolve('/m/Song.sasproject.zip'), bytes: 42, notes: ['One sound is kept outside the project.'] });
  const r = await run('project_export', { outputPath: '/m/Song.sasproject.zip' });
  expect(mockExportFile).toHaveBeenCalledWith(path.resolve('/m/Song.sasproject.zip'));
  expect(mockExport).not.toHaveBeenCalled();
  expect(r).toMatchObject({ success: true, changes: { format: 'zip', bytes: 42, notes: ['One sound is kept outside the project.'], warnings: [] } });
  expect(r.message).toContain('One sound is kept outside the project.');
  mockExportFile.mockResolvedValueOnce({ success: false, errorCode: 'EXPORT_EXISTS', error: 'It already exists.' });
  expect(await run('project_export', { outputPath: '/m/Song.zip' })).toMatchObject({ success: false, error: 'EXPORT_EXISTS' });
});

it('a name with the earlier ending gets the new one in its place, for an export and a Save As', async () => {
  mockExport.mockReset();
  mockExport.mockResolvedValueOnce({ success: true, projectId: 'core:/m/A.sasproject', filePath: '/m/copy.sasproject' });
  await run('project_export', { outputPath: '/m/copy.sasproj' });
  expect(mockExport).toHaveBeenCalledWith(path.resolve('/m/copy.sasproject'));
  mockSaveAs.mockReset();
  mockSaveAs.mockResolvedValueOnce({ success: true, projectId: 'core:/m/copy.sasproject', filePath: '/m/copy.sasproject' });
  await run('project_save_as', { outputPath: '/m/copy.sasproj' });
  expect(mockSaveAs.mock.calls[0][0]).toBe(path.resolve('/m/copy.sasproject'));
});

describe('a track\'s effects through its panel', () => {
  it('add, list, bypass, move and remove land in the document as the owning panel\'s host calls', async () => {
    const add = await run('fx_add_plugin', { track: 'Bass', pluginId: VALHALLA_ID });
    expect(add).toMatchObject({ success: true, changes: { trackId: IDS.bass, pluginIndex: 1, pluginId: VALHALLA_ID, name: 'ValhallaRoom' } });
    expect(track(IDS.bass).chain.map((s) => s.fields.identifier)).toEqual(['VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b', VALHALLA_CLASS]);
    // as the panel that owns the track (its host method's actor rule), never the legacy rack
    expect(fake.hostingOf('plugin.load')).toEqual([expect.objectContaining({ trackId: IDS.bass, pluginId: VALHALLA_ID })]);
    const list = await run('fx_list_plugins', { track: 'Bass' });
    expect((list.changes as { plugins: Array<{ index: number; name: string; id: string }> }).plugins.map((p) => [p.index, p.name, p.id])).toEqual([
      [0, 'VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b', 'VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b'],
      [1, 'ValhallaRoom', VALHALLA_ID],
    ]);
    expect((await run('fx_set_bypass', { track: 'Bass', pluginIndex: 1, bypass: true })).success).toBe(true);
    expect(track(IDS.bass).chain[1]?.enabled).toBe(false);
    expect((await run('fx_set_bypass', { track: 'Bass', pluginIndex: 1, bypass: false })).success).toBe(true);
    expect(track(IDS.bass).chain[1]?.enabled).toBe(true);
    const second = await run('fx_add_plugin', { track: 'Bass', pluginId: VALHALLA_ID });
    expect(second.changes).toMatchObject({ pluginIndex: 2 });
    const movedSlot = track(IDS.bass).chain[2]?.id;
    expect((await run('fx_move_plugin', { track: 'Bass', fromIndex: 2, toIndex: 1 })).success).toBe(true);
    expect(track(IDS.bass).chain[1]?.id).toBe(movedSlot);
    expect((await run('fx_remove_plugin', { track: 'Bass', pluginIndex: 1 })).success).toBe(true);
    expect(track(IDS.bass).chain.map((s) => s.id)).not.toContain(movedSlot);
  });

  it('refuses before anything is sent: a track no panel owns, a bad index, an instrument as an effect', async () => {
    const n = fake.hosting.length;
    expect(await run('fx_add_plugin', { track: 'Bass', panel: 'bass', pluginId: VALHALLA_ID })).toMatchObject({ success: false, error: 'ambiguous_place' });
    expect(await run('fx_add_plugin', { pluginId: VALHALLA_ID })).toMatchObject({ success: false, error: 'missing_track' });
    expect((await run('fx_list_plugins', { panel: 'trombones' })).success).toBe(false);
    expect(await run('fx_add_plugin', { track: 'Pad', pluginId: VALHALLA_ID })).toMatchObject({ success: false, error: 'track_not_owned' });
    expect(await run('fx_remove_plugin', { track: 'Bass', pluginIndex: -1 })).toMatchObject({ success: false, error: 'bad_index' });
    expect(await run('fx_set_bypass', { track: 'Bass', pluginIndex: 0, bypass: 'yes' })).toMatchObject({ success: false, error: 'bad_bypass' });
    expect((await run('fx_add_plugin', { track: 'Bass', pluginId: 'Surge XT' })).success).toBe(false);
    expect(fake.hosting.length).toBe(n);
  });
});

describe('mgmt re-read: an FX edit never moves the panels\' scene; Save As targets', () => {
  it('fx edits on a BACKGROUND scene\'s track pass no scene to the invoke chain (no repoint, no onSceneChanged)', async () => {
    const far = (await dispatchCoreHostMethod({ pluginId: 'sas-bass', activeSceneId: IDS.chorus, projectRef: PROJECT_REF_ID }, 'createTrack', [{ name: 'Far Bass', loadSynth: false }])) as { id: string };
    mockInvokes.length = 0;
    const add = await run('fx_add_plugin', { track: far.id, pluginId: VALHALLA_ID, index: 0 });
    expect(add.success).toBe(true);
    expect((await run('fx_set_bypass', { track: far.id, pluginIndex: 0, bypass: true })).success).toBe(true);
    expect((await run('fx_add_plugin', { track: far.id, pluginId: VALHALLA_ID })).success).toBe(true);
    expect((await run('fx_move_plugin', { track: far.id, fromIndex: 1, toIndex: 0 })).success).toBe(true);
    expect((await run('fx_remove_plugin', { track: far.id, pluginIndex: 0 })).success).toBe(true);
    expect((await run('fx_list_plugins', { track: far.id })).success).toBe(true);
    expect(findCoreTrack(activeCoreDocument()!.doc.project, far.id)!.scene.id).toBe(IDS.chorus);
    expect(mockInvokes.length).toBeGreaterThanOrEqual(6);
    expect(mockInvokes.filter((c) => c.sceneId !== undefined)).toEqual([]);
  });

  it('project_save_as refuses another user\'s ~name, the app data folder and a legacy project; ~/ is expanded', async () => {
    expect(await run('project_save_as', { outputPath: '~bob/Song' })).toMatchObject({ success: false, error: 'fs_path_invalid' });
    expect(await run('project_save_as', { outputPath: '/Users/me/Music/Album.sas/Inner' })).toMatchObject({ success: false, error: 'fs_path_invalid', message: expect.stringMatching(/legacy project/) });
    expect(await run('project_save_as', { outputPath: '/m/Old.sasproj/x' })).toMatchObject({ success: false, error: 'fs_path_invalid' });
    expect(mockSaveAs).not.toHaveBeenCalled();
    expect(await unsafeSaveAsTarget('/ud/projects/A.sasproject', '/ud')).toMatch(/app's own data folder/);
    expect(await unsafeSaveAsTarget('/ud/A.sasproject', '/ud')).toMatch(/app's own data folder/);
    expect(await unsafeSaveAsTarget('/udx/A.sasproject', '/ud')).toBeNull();
    expect(await unsafeSaveAsTarget('/Users/me/Music/New engine/A.sasproject', '/ud')).toBeNull();
    mockSaveAs.mockImplementation(async (p: string) => ({ success: true, projectId: `core:${p}`, filePath: p }));
    expect((await run('project_save_as', { outputPath: '~/Music/Copy' })).success).toBe(true);
    expect(mockSaveAs).toHaveBeenCalledWith(path.join(os.homedir(), 'Music', 'Copy.sasproject'));
  });
});

describe('a panel bus\'s effects (dsl_bus_set_fx / dsl_bus_inspect)', () => {
  it('add by name engages the bus; inspect lists it; bypass, enable and remove by name or index (S-573: clear is served, see core-ui-parity-handlers.s573)', async () => {
    const kit = await dispatchCoreHostMethod({ pluginId: DRUM, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, 'createTrack', [{ name: 'Kit', loadSynth: false }]);
    expect(kit).toBeTruthy();
    const before = await run('dsl_bus_inspect', { panel: 'drums' });
    expect(before).toMatchObject({ success: true, changes: { engaged: false, fx: [] } });
    const add = await run('dsl_bus_set_fx', { panel: 'drums', action: 'add', fx: 'valhalla' });
    expect(add).toMatchObject({ success: true, changes: { panel: 'drums', sceneId: IDS.verse, engaged: true, fx: [{ index: 0, pluginId: VALHALLA_ID, name: 'ValhallaRoom', enabled: true }] } });
    expect(verse().buses.some((b) => b.chain.some((s) => s.fields.identifier === VALHALLA_CLASS))).toBe(true);
    expect((await run('dsl_bus_set_fx', { panel: 'drums', action: 'bypass', fx: 'ValhallaRoom' })).changes).toMatchObject({ fx: [{ enabled: false }] });
    expect((await run('dsl_bus_set_fx', { panel: 'drums', action: 'enable', index: 0 })).changes).toMatchObject({ fx: [{ enabled: true }] });
    expect(await run('dsl_bus_set_fx', { panel: 'drums', action: 'remove', fx: 'nothing-like-it' })).toMatchObject({ success: false, error: 'unsupported_value' });
    expect((await run('dsl_bus_set_fx', { panel: 'drums', action: 'remove', fx: 'valhalla' })).changes).toMatchObject({ fx: [] });
    expect(await run('dsl_bus_set_fx', { panel: 'drums', action: 'add', fx: 'no such fx' })).toMatchObject({ success: false, error: 'unsupported_value' });
    expect(await run('dsl_bus_set_fx', { panel: 'nowhere', action: 'add', fx: 'x' })).toMatchObject({ success: false, error: 'unknown_panel' });
  });
});
