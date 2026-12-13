/**
 * @jest-environment node
 *
 * D-688 (Steve: "A 'remove sample' command (Recommended)"): an explicit remove of a sample imported into a core project
 * (S-871 P3a, `sas-app/projectSamples`), headless through the registry (D-499):
 *   - remove_project_sample drops the record from the index with ONE index write in the host's namespace; nothing is
 *     sent to the core (no intent, no file deleted: the blob is left to the core's GC);
 *   - refused, in words and with the uses named, while a clip plays the blob or a track records the sample;
 *   - an id the project does not hold, or of another shape, is `sample_not_found`; nothing is written;
 *   - nothing disappears on its own: an import, a placement and a track delete never drop a record.
 * Over the fake core's import wire (fixtures/core-clip-edit-fake.ts) and an in-memory S6 port; the legacy engine and
 * the music DB are never touched (their mocks throw).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../sample-ingestion-service', () => ({
  getSampleIngestionService: () => {
    throw new Error('the library ingestion ran on a core project');
  },
  getSamplesDirectory: () => {
    throw new Error('the library folder was asked');
  },
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async () => undefined),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set()),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
jest.mock('../../toast-helper', () => ({ showToast: jest.fn() }));
jest.mock('../../ipc-plugin-host', () => ({
  invokePluginHostMethod: async (pluginId: string, method: string, args: unknown[], sceneId: string | null | undefined): Promise<unknown> => {
    const { dispatchCoreHostMethod } = jest.requireActual('../core-host-methods') as typeof import('../core-host-methods');
    const { PROJECT_REF_ID, IDS: ids } = jest.requireActual('./fixtures/core-s3-transcripts') as typeof import('./fixtures/core-s3-transcripts');
    const p = dispatchCoreHostMethod({ pluginId, activeSceneId: typeof sceneId === 'string' ? sceneId : ids.verse, projectRef: PROJECT_REF_ID }, method, args);
    if (p !== null) return p;
    throw new Error(`as-is host method ${method} is not served in this test`);
  },
}));

import { dispatchCoreHostMethod } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { _setCoreSampleLibraryForTests, type CoreSampleLibrary } from '../core-sample-tracks';
import { _resetCoreProjectSamplesForTests, _setProjectSampleAnalyzerForTests, parseProjectSamples, projectSampleUses } from '../core-project-samples';
import { registerCorePanelDataPort } from '../core-panel-data-port';
import { FakeClipEditCore, FakePanelDataPort } from './fixtures/core-clip-edit-fake';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { coreTracks, type CoreDocument } from '../core-document';
import { IntentLog } from '../intent-log';
import { ToolRegistry } from '../tool-registry';
import { CORE_ONLY_TOOLS, CORE_ROUTED_TOOLS } from '../../tools/tool-core-classification';
import { remove_project_sample } from '../../tools/core-sample-tools';
import type { PluginTrackHandle } from '../../../shared/types/plugin-sdk.types';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';

const LOOPS = '@signalsandsorcery/loops';

let fake: FakeClipEditCore;
let port: FakePanelDataPort;
let dir: string;
let kick: string;
let snare: string;

const lib: CoreSampleLibrary = { getSampleById: () => null, getSampleByFilePath: () => null };

function host(method: string, args: unknown[]): Promise<unknown> {
  const p = dispatchCoreHostMethod({ pluginId: LOOPS, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, method, args);
  if (p === null) throw new Error(`${method} is not routed`);
  return p;
}

function tool(name: string, params: Record<string, unknown>): Promise<OperationResult> {
  return ToolRegistry.getInstance().execute(name, params, { provenance: 'user' });
}

function kept(): string[] {
  return parseProjectSamples(port.values.get('sas-app|project|projectSamples') ?? null).map((s) => s.filename);
}

async function importBoth(): Promise<{ kickId: string; snareId: string }> {
  const r = await tool('import_samples', { paths: [kick, snare] });
  expect(r.success).toBe(true);
  const [kickId, snareId] = (r.changes as { sampleIds: string[] }).sampleIds;
  return { kickId: kickId!, snareId: snareId! };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  const registry = ToolRegistry.getInstance();
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = { name, description: name, inputSchema: { type: 'object', properties: {}, required: [] }, handler: async (): Promise<OperationResult> => { throw new Error(`the legacy handler of ${name} ran on a core project`); } };
    registry.register(def);
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd688-'));
  kick = path.join(dir, 'kick.wav');
  snare = path.join(dir, 'snare.aiff');
  fs.writeFileSync(kick, 'RIFF');
  fs.writeFileSync(snare, 'FORM');
  fake = new FakeClipEditCore();
  installFakeCore(fake);
  port = new FakePanelDataPort();
  registerCorePanelDataPort(port);
  _setCoreHostingEngineForTests(async () => fake);
  _setCoreSampleLibraryForTests(lib);
  _resetCoreHostingForTests();
  _resetCoreProjectSamplesForTests();
  _setProjectSampleAnalyzerForTests(async () => null);
});

afterEach(() => {
  uninstallFakeCore();
  registerCorePanelDataPort(null);
  _setCoreHostingEngineForTests(null);
  _setCoreSampleLibraryForTests(null);
  _setProjectSampleAnalyzerForTests(null);
  ToolRegistry.getInstance().clear();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('remove_project_sample (D-688)', () => {
  it('is a core-only, core-routed tool; on a legacy project it answers in words', async () => {
    expect(CORE_ROUTED_TOOLS).toContain('remove_project_sample');
    expect(CORE_ONLY_TOOLS.has('remove_project_sample')).toBe(true);
    const legacy = await remove_project_sample.handler({ sampleId: 'core-sample:x' });
    expect(legacy.success).toBe(false);
    expect(legacy.message).toMatch(/new engine only/);
  });

  it('removes an unused sample with ONE index write; nothing is sent to the core and no file is deleted', async () => {
    const { snareId } = await importBoth();
    const writes = port.writes.length;
    const submits = fake.appSubmits().length;
    const r = await tool('remove_project_sample', { sampleId: snareId });
    expect(r).toMatchObject({ success: true, changes: { sampleId: snareId, filename: 'snare.aiff' } });
    expect(kept()).toEqual(['kick.wav']);
    expect(port.writes.slice(writes).map((w) => [w.caller.pluginId, w.key])).toEqual([['sas-app', 'projectSamples']]);
    expect(fake.appSubmits().length).toBe(submits);
    expect(fs.existsSync(snare)).toBe(true);
    // removed means gone: a second remove names the miss
    expect(await tool('remove_project_sample', { sampleId: snareId })).toMatchObject({ success: false, error: 'sample_not_found' });
  });

  it('is refused while a clip plays the blob, naming the track; after the track is deleted it goes', async () => {
    const { kickId } = await importBoth();
    const h = (await host('createSampleTrack', [kickId])) as PluginTrackHandle;
    const writes = port.writes.length;
    const r = await tool('remove_project_sample', { sampleId: kickId });
    expect(r).toMatchObject({ success: false, error: 'sample_in_use', changes: { sampleId: kickId, uses: [expect.objectContaining({ trackId: h.id, trackName: 'kick.wav', clipId: expect.any(String) })] } });
    expect(r.message).toMatch(/still used by a track \('kick\.wav' in '/);
    expect(port.writes.length).toBe(writes);
    expect(kept()).toEqual(['kick.wav', 'snare.aiff']);

    await host('deleteSampleTrack', [h.id]);
    // nothing disappears on its own: the delete left the record
    expect(kept()).toEqual(['kick.wav', 'snare.aiff']);
    expect(await tool('remove_project_sample', { sampleId: kickId })).toMatchObject({ success: true });
    expect(kept()).toEqual(['snare.aiff']);
  });

  it('a track that only records the sample (a fit plays another blob) counts as a use', async () => {
    const { kickId } = await importBoth();
    const h = (await host('createSampleTrack', [kickId])) as PluginTrackHandle;
    const doc = activeCoreDocument()!.doc;
    const rec = parseProjectSamples(port.values.get('sas-app|project|projectSamples'))[0]!;
    // the same document, but the track plays a fitted copy and keeps the import as its sample record
    const fitted: CoreDocument = JSON.parse(JSON.stringify(doc)) as CoreDocument;
    const t = coreTracks(fitted.project).find((x) => x.track.id === h.id)!.track;
    for (const c of t.audioClips) c.source = `audio/${'f'.repeat(64)}.wav`;
    expect(projectSampleUses(fitted, rec)).toEqual([expect.objectContaining({ trackId: h.id })]);
    expect(projectSampleUses(fitted, rec)[0]!.clipId).toBeUndefined();
    // a different sample is not in use by it
    expect(projectSampleUses(fitted, { id: `core-sample:${'a'.repeat(64)}`, source: `audio/${'a'.repeat(64)}.wav` })).toEqual([]);
  });

  it('an id the project does not hold, or of another shape, is sample_not_found; a missing id is a validation failure', async () => {
    await importBoth();
    const writes = port.writes.length;
    expect(await tool('remove_project_sample', { sampleId: `core-sample:${'9'.repeat(64)}` })).toMatchObject({ success: false, error: 'sample_not_found' });
    expect(await tool('remove_project_sample', { sampleId: 'lib-123' })).toMatchObject({ success: false, error: 'sample_not_found' });
    expect(await tool('remove_project_sample', {})).toMatchObject({ success: false, error: 'missing sampleId' });
    expect(port.writes.length).toBe(writes);
    expect(kept()).toEqual(['kick.wav', 'snare.aiff']);
  });

  it('a remove the core did not accept reports failure and keeps the record (the index write is awaited, S-871 P3a)', async () => {
    const { snareId } = await importBoth();
    port.acceptedFailures.push(new Error('ENGINE_ERROR: the core refused the write'));
    const accepted = port.acceptedWrites.length;
    const r = await tool('remove_project_sample', { sampleId: snareId });
    expect(r.success).toBe(false);
    expect(port.acceptedWrites.length).toBe(accepted + 1);
    expect(kept()).toEqual(['kick.wav', 'snare.aiff']);
    // the next remove, accepted, goes
    expect(await tool('remove_project_sample', { sampleId: snareId })).toMatchObject({ success: true });
    expect(kept()).toEqual(['kick.wav']);
  });

  it('a storage that cannot confirm a write refuses the remove before any write', async () => {
    const { snareId } = await importBoth();
    const writes = port.writes.length;
    const bare = Object.assign(Object.create(Object.getPrototypeOf(port) as object) as FakePanelDataPort, port, { setAccepted: undefined });
    registerCorePanelDataPort(bare);
    const r = await tool('remove_project_sample', { sampleId: snareId });
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/nothing was removed/);
    expect(port.writes.length).toBe(writes);
    expect(kept()).toEqual(['kick.wav', 'snare.aiff']);
  });
});
