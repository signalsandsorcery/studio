/**
 * @jest-environment node
 *
 * J1 of the P5-P8 survey (S-871, app Rust-only cutover). Steve, verbatim (D-684): port everything left to the core.
 *   - sas_analyze_audio and process_audio are `machine` tools: a file path in, sas-audio-tool out, no project, engine or
 *     music DB. On a core project they run through the real registry gate as they are (headless, D-499): the legacy
 *     engine and the music DB throw if reached, and the fake core sees no call.
 *   - sas_split_stems (registered with `name: ACTION`, so the guard used to miss it) was refused here with its own
 *     words (D-671) until J7 made it a machine tool too (a file in, stems in a temp folder: core-stems.j7.test.ts).
 *     import_track_from_scene was too until J2 routed it (core-track-import.j2.test.ts). (mattergraph_render_track was
 *     refused here too until D-686 retired it: RETIRED_TOOLS.)
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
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
jest.mock('../../../services/agent-consent', () => ({
  requireConsent: jest.fn(async () => ({ approved: true })),
}));
const mockExtract = jest.fn(async (_p: string) => ({
  success: true,
  features: { bpm: 120, durationSeconds: 8, sampleRate: 44100, channels: 2 },
}));
jest.mock('../../../services/audio-feature-service', () => ({
  extractAudioFeatures: (p: string) => mockExtract(p),
  detectKey: jest.fn(),
  measureLoudness: jest.fn(),
  extractOnsets: jest.fn(),
}));
jest.mock('../../../services/audio-tool-installer', () => ({
  AudioToolInstallerService: { getBinaryPath: () => '/mock/sas-audio-tool' },
}));
const execCalls: string[][] = [];
jest.mock('child_process', () => ({
  execFile: jest.fn((_bin: string, args: string[], _opts: unknown, cb: (err: Error | null, out: { stdout: string; stderr: string }) => void) => {
    execCalls.push(args);
    const i = args.indexOf('--output');
    if (i >= 0) fs.writeFileSync(args[i + 1] as string, 'RIFFfake');
    cb(null, { stdout: '', stderr: '' });
  }),
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { classifyToolForCore, coreUnavailableReason } from '../../tool-core-classification';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { sas_analyze_audio } from '../../audio-analysis-tools';
import { process_audio } from '../../audio-bridge-tools';
import { wait_for_job } from '../../job-tools';

let fake: FakeCore;
let tmp: string;
const registry = ToolRegistry.getInstance();

function registerTools(): void {
  registry.clear();
  registry.register(sas_analyze_audio);
  registry.register(process_audio);
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const changes = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  execCalls.length = 0;
  mockExtract.mockClear();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-j1-'));
  registerTools();
  fake = installFakeCore();
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  fs.rmSync(tmp, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('J1: sas_analyze_audio and process_audio are machine tools on core projects', () => {
  it('are classified machine (as-is); J7 (S-871): sas_split_stems too (a file in, stems in a temp folder)', () => {
    for (const n of ['sas_analyze_audio', 'process_audio', 'sas_split_stems']) {
      expect(classifyToolForCore(n)).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
      expect(coreUnavailableReason(n)).toBeNull();
    }
  });

  it('sas_analyze_audio analyses a file on a core project with no core, engine or DB call', async () => {
    const wav = path.join(tmp, 'in.wav');
    fs.writeFileSync(wav, 'RIFFfake');
    const queued = await run('sas_analyze_audio', { path: wav });
    expect(queued.success).toBe(true);
    const jobId = changes(queued).jobId as string;
    expect(typeof jobId).toBe('string');
    let waited: OperationResult | undefined;
    const deadline = Date.now() + 5000;
    do {
      waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    } while (changes(waited).stillWaiting === true && Date.now() < deadline);
    expect(changes(waited).status).toBe('completed');
    const inner = changes(waited).result as OperationResult;
    expect(inner.success).toBe(true);
    expect((inner.changes as Record<string, unknown>).features).toMatchObject({ bpm: 120, durationSeconds: 8 });
    expect(mockExtract).toHaveBeenCalledWith(wav);
    expect(fake.calls).toEqual([]);
  });

  it('process_audio writes a processed copy on a core project with no core, engine or DB call', async () => {
    const wav = path.join(tmp, 'in.wav');
    fs.writeFileSync(wav, 'RIFFfake');
    const r = await run('process_audio', { inputPath: wav, operations: [{ tool: 'normalize', params: {} }] });
    expect(r.success).toBe(true);
    expect(execCalls.length).toBeGreaterThan(0);
    expect(execCalls[0]?.[0]).toBe('normalize');
    expect(fs.existsSync(changes(r).outputPath as string)).toBe(true);
    expect(fake.calls).toEqual([]);
  });
});

describe('J1: the routed twins', () => {
  it('the stems\' import path is routed; J2 routed import_track_from_scene', () => {
    for (const n of ['import_samples', 'add_sample_track', 'import_track_from_scene']) {
      expect(classifyToolForCore(n)).toEqual({ core: 'native', route: 'core' });
    }
  });
});
