/**
 * @jest-environment node
 *
 * J6 of the P5-P8 survey (S-871, app Rust-only cutover). Steve, verbatim (D-684): port everything left to the core.
 *
 * `import_samples_by_criteria` on a project of the engine core, headless through the registry (D-499): the legacy scan
 * and filter (the bundled audio tool's tempo, machine-level: mocked here), then the matches INTO THE PROJECT through the
 * S-871 P3a path (`audio.import` over the fake core's import wire, ONE `sas-app/projectSamples` index write). Never the
 * v1 sample library, its ingestion or folders, the music DB or the legacy engine (D-488, D-452: their mocks throw).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: jest.fn(() => {
      throw new Error('the legacy project binding was read on a core project');
    }),
  },
}));
jest.mock('../../../services/sample-ingestion-service', () => ({
  getSampleIngestionService: () => {
    throw new Error('the library ingestion ran on a core project');
  },
  computeMD5: async (p: string) => require('crypto').createHash('md5').update(require('fs').readFileSync(p)).digest('hex'),
  getSamplesDirectory: () => {
    throw new Error('the library folder was asked');
  },
  getSamplesCategoryDirectory: () => {
    throw new Error('the library folder was asked');
  },
}));
jest.mock('../../../services/plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async () => undefined),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set()),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
jest.mock('../../../toast-helper', () => ({ showToast: jest.fn() }));
const mockConsent = jest.fn(async (_req: unknown) => ({ approved: true }));
jest.mock('../../../services/agent-consent', () => ({
  requireConsent: (req: unknown) => mockConsent(req),
}));
/** The audio tool's tempo by file name (the scan's analysis); a name not listed fails its analysis. */
const tempoOf = new Map<string, number>();
const analysed: string[] = [];
jest.mock('../../../services/audio-feature-service', () => ({
  extractAudioFeatures: async (p: string) => {
    analysed.push(p);
    const bpm = tempoOf.get(require('path').basename(p));
    return bpm === undefined ? { success: false, error: 'analyze failed: not audio' } : { success: true, features: { bpm, durationSeconds: 4, sampleRate: 44100, channels: 2 } };
  },
  detectKey: jest.fn(),
  measureLoudness: jest.fn(),
  extractOnsets: jest.fn(),
}));

import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../../../services/core-plugin-hosting';
import { _setCoreSampleLibraryForTests, _resetCoreFitsForTests, type CoreSampleLibrary } from '../../../services/core-sample-tracks';
import { _resetCoreProjectSamplesForTests, _setProjectSampleAnalyzerForTests, parseProjectSamples } from '../../../services/core-project-samples';
import { registerCorePanelDataPort } from '../../../services/core-panel-data-port';
import { FakeClipEditCore, FakePanelDataPort } from '../../../services/__tests__/fixtures/core-clip-edit-fake';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { getSharedEngine } from '../../../../audio-engine/engine-client';
import { IntentLog } from '../../../services/intent-log';
import { ToolRegistry } from '../../../services/tool-registry';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { CORE_SAMPLE_TOOL_HANDLERS } from '../core-sample-handlers';
import { import_samples_by_criteria } from '../../sample-scan-tools';
import { wait_for_job } from '../../job-tools';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';

jest.setTimeout(20_000);

let fake: FakeClipEditCore;
let port: FakePanelDataPort;
let dir: string;
const libraryAsked: string[] = [];
const lib: CoreSampleLibrary = {
  getSampleById: (id: string) => {
    libraryAsked.push(id);
    return null;
  },
  getSampleByFilePath: () => null,
};

const registry = ToolRegistry.getInstance();
const tool = (params: Record<string, unknown>): Promise<OperationResult> => registry.execute('import_samples_by_criteria', params, { provenance: 'user' });
const changes = (r: OperationResult | undefined): Record<string, unknown> => (r?.changes ?? {}) as Record<string, unknown>;

/** Queue the tool, then wait out its job: the job's own result. */
async function runJob(params: Record<string, unknown>): Promise<OperationResult> {
  const queued = await tool(params);
  expect(queued.success).toBe(true);
  const jobId = changes(queued).jobId as string;
  expect(typeof jobId).toBe('string');
  let waited: OperationResult | undefined;
  const deadline = Date.now() + 10_000;
  do {
    waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
  } while (changes(waited).stillWaiting === true && Date.now() < deadline);
  expect(changes(waited).status).toBe('completed');
  return changes(waited).result as OperationResult;
}

function write(rel: string, bytes = 'RIFF'): string {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, bytes);
  return p;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry.clear();
  registry.register(import_samples_by_criteria);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j6-'));
  libraryAsked.length = 0;
  analysed.length = 0;
  tempoOf.clear();
  mockConsent.mockClear();
  mockConsent.mockImplementation(async () => ({ approved: true }));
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

afterEach(async () => {
  expect(getSharedEngine).not.toHaveBeenCalled();
  expect(libraryAsked).toEqual([]);
  uninstallFakeCore();
  registerCorePanelDataPort(null);
  _setCoreHostingEngineForTests(null);
  _setCoreSampleLibraryForTests(null);
  _setProjectSampleAnalyzerForTests(null);
  await _resetCoreFitsForTests();
  registry.clear();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('J6: import_samples_by_criteria on a core project', () => {
  it('is routed to its core handler', () => {
    expect(classifyToolForCore('import_samples_by_criteria')).toEqual({ core: 'native', route: 'core' });
    expect(CORE_ROUTED_TOOLS).toContain('import_samples_by_criteria');
    expect(CORE_TOOL_HANDLERS.import_samples_by_criteria).toBe(CORE_SAMPLE_TOOL_HANDLERS.import_samples_by_criteria);
  });

  it('scans and filters by tempo, then imports only the matches INTO THE PROJECT (one index write); a re-run is duplicates', async () => {
    const a = write('loops/a_120.wav');
    const b = write('loops/deep/b_121.aiff', 'FORM');
    write('loops/c_90.wav');
    write('loops/broken.wav');
    write('loops/readme.txt', 'x');
    tempoOf.set('a_120.wav', 120).set('b_121.aiff', 121.4).set('c_90.wav', 90);

    const r = await runJob({ rootPath: dir, bpm: 120, bpmTolerance: 2 });
    expect(r).toMatchObject({ success: true, action: 'import_samples_by_criteria' });
    expect(changes(r)).toMatchObject({ resolvedPath: dir, scanned: 4, matched: 2, imported: 2, skipped: 0, duplicates: 0, destination: 'project' });
    expect(changes(r).failed).toEqual([{ file: path.join(dir, 'loops/broken.wav'), error: 'analyze failed: not audio' }]);
    const ids = changes(r).sampleIds as string[];
    expect(ids).toEqual([expect.stringMatching(/^core-sample:[0-9a-f]{64}$/), expect.stringMatching(/^core-sample:[0-9a-f]{64}$/)]);
    expect(r.events).toEqual([expect.objectContaining({ type: 'sample:imported' })]);
    expect(r.message).toMatch(/imported 2 into this project/);
    // only the matches reach the core, through audio.import; ONE index write in the host's namespace keeps them
    expect(fake.imports.map((i) => i.filePath).sort()).toEqual([a, b].sort());
    expect(port.writes.map((w) => [w.caller.pluginId, w.key])).toEqual([['sas-app', 'projectSamples']]);
    expect(parseProjectSamples(port.values.get('sas-app|project|projectSamples')).map((s) => s.id).sort()).toEqual([...ids].sort());
    // an import is no intent: the document is unchanged
    expect(fake.appSubmits()).toEqual([]);
    // the consent names the project, not the library
    expect(JSON.stringify(mockConsent.mock.calls[0]?.[0])).toMatch(/into this project/);

    const again = await runJob({ rootPath: dir, bpm: 120 });
    expect(changes(again)).toMatchObject({ matched: 2, imported: 0, skipped: 2, duplicates: 2 });
    expect([...(changes(again).sampleIds as string[])].sort()).toEqual([...ids].sort());
    expect(port.writes.length).toBe(1);
  });

  it('no match: nothing is sent to the core and nothing is written', async () => {
    write('c_90.wav');
    tempoOf.set('c_90.wav', 90);
    const r = await runJob({ rootPath: dir, bpm: 140 });
    expect(r).toMatchObject({ success: true, changes: { scanned: 1, matched: 0, imported: 0, sampleIds: [] } });
    expect(fake.imports).toEqual([]);
    expect(port.writes).toEqual([]);
  });

  it('refuses bad input and a denied consent before any file is read, with no job', async () => {
    write('a_120.wav');
    expect(await tool({ rootPath: dir })).toMatchObject({ success: false, error: 'missing_criteria' });
    expect(await tool({ bpm: 120 })).toMatchObject({ success: false, error: 'missing_rootPath' });
    expect(await tool({ rootPath: path.join(dir, 'a_120.wav'), bpm: 120 })).toMatchObject({ success: false, error: 'not_a_directory' });
    expect(mockConsent).not.toHaveBeenCalled();
    mockConsent.mockImplementation(async () => ({ approved: false }));
    expect(await tool({ rootPath: dir, bpm: 120 })).toMatchObject({ success: false, error: 'consent_denied' });
    expect(analysed).toEqual([]);
    expect(fake.imports).toEqual([]);
  });
});
