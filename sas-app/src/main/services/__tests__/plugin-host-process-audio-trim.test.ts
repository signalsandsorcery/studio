/**
 * @jest-environment node
 *
 * PluginHost.processAudio's `trim` takes seconds, as the SDK says, and cuts at the file's own sample rate: the same
 * arguments the process_audio tool builds (services/audio-trim-args.ts).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let testDb: Database.Database;
let tmpDir: string | undefined;
const mockScratchUserData = path.join(os.tmpdir(), 'sas-trim-userdata-unused');

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));
jest.mock('../../../shared/paths', () => ({
  ...(jest.requireActual('../../../shared/paths') as Record<string, unknown>),
  getConsistentUserDataPath: () => tmpDir ?? mockScratchUserData,
}));
jest.mock('../audio-tool-installer', () => ({
  AudioToolInstallerService: { getBinaryPath: () => '/nonexistent/sas-audio-tool' },
}));
const mockExecFile = jest.fn();
jest.mock('child_process', () => ({
  ...(jest.requireActual('child_process') as Record<string, unknown>),
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));
const mockFeatures = jest.fn<(...args: unknown[]) => Promise<unknown>>();
jest.mock('../audio-feature-service', () => ({
  ...(jest.requireActual('../audio-feature-service') as Record<string, unknown>),
  extractAudioFeatures: (...args: unknown[]) => mockFeatures(...args),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { createTestDatabase, seedProject } from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB: the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN = '@signalsandsorcery/stems-generator';

describe('PluginHost.processAudio: trim in seconds', () => {
  let input: string;
  let host: PluginHostImpl;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-trim-'));
    input = path.join(tmpDir, 'in.wav');
    fs.writeFileSync(input, Buffer.from('RIFFfake'));
    testDb = await createTestDatabase();
    const project = seedProject(testDb, { tempo: 120 });
    host = new PluginHostImpl(PLUGIN, { projectId: project.id, generatorType: 'stems' });
    mockExecFile.mockReset().mockImplementation((...a: unknown[]) => (a[a.length - 1] as (e: null, o: string, x: string) => void)(null, '', ''));
    mockFeatures.mockReset().mockResolvedValue({ success: true, features: { sampleRate: 44_100, durationSeconds: 4 } });
  });
  afterEach(() => {
    testDb.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const argsOf = (call: number): string[] => mockExecFile.mock.calls[call][1] as string[];
  const refusal = async (params: { start?: number; end?: number }): Promise<PluginError> => {
    const err = await host.processAudio(input, [{ tool: 'trim', params }]).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(PluginError);
    return err as PluginError;
  };

  it('cuts from start to end, in samples at the rate of the file', async () => {
    const r = await host.processAudio(input, [{ tool: 'trim', params: { start: 0.5, end: 2 } }]);
    const args = argsOf(0);
    expect(args[0]).toBe('trim-range');
    expect(args[args.indexOf('--input') + 1]).toBe(input);
    expect(args[args.indexOf('--output') + 1]).toBe(r.outputPath);
    expect(args[args.indexOf('--start-sample') + 1]).toBe('22050');
    expect(args[args.indexOf('--duration-samples') + 1]).toBe('66150');
  });

  it('without an end it keeps the rest of the file', async () => {
    await host.processAudio(input, [{ tool: 'trim', params: { start: 1 } }]);
    const args = argsOf(0);
    expect(args[args.indexOf('--duration-samples') + 1]).toBe(String(3 * 44_100));
  });

  it('after another operation it reads the rate of that result, not of the input', async () => {
    await host.processAudio(input, [{ tool: 'normalize' }, { tool: 'trim', params: { end: 1 } }]);
    expect(mockFeatures.mock.calls[0][0]).toBe(argsOf(0)[argsOf(0).indexOf('--output') + 1]);
  });

  it.each([
    [{ start: -1 }, 'INVALID_TRIM_START'],
    [{ start: 2, end: 1 }, 'INVALID_TRIM_RANGE'],
    [{ start: 0, end: 9 }, 'INVALID_TRIM_END'],
  ])('refuses %j as the caller\'s mistake and runs nothing', async (params, reason) => {
    const e = await refusal(params);
    expect(e.code).toBe('VALIDATION_ERROR');
    expect(e.details).toEqual({ reason });
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('refuses a backwards range before it reads the file', async () => {
    await refusal({ start: 2, end: 1 });
    expect(mockFeatures).not.toHaveBeenCalled();
  });

  it('a file whose rate cannot be read is not the caller\'s mistake', async () => {
    mockFeatures.mockResolvedValue({ success: false, error: 'unreadable' });
    const e = await refusal({ start: 0, end: 1 });
    expect(e.code).toBe('ENGINE_ERROR');
    expect(e.details).toEqual({ reason: 'TRIM_PROBE_FAILED' });
  });

  it('eq applies every band that is asked for', async () => {
    await host.processAudio(input, [{ tool: 'eq', params: { low_gain: 3, high_gain: -2 } }]);
    expect(mockExecFile.mock.calls.map((call) => (call[1] as string[]).slice(5))).toEqual([['--freq', '120', '--gain-db', '3'], ['--freq', '8000', '--gain-db', '-2']]);
  });
});
