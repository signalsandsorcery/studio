/**
 * @jest-environment node
 *
 * #579 (Steve, D-872): PluginHost.processAudio's compress op with the bundled ffmpeg missing. The panel (the UI path)
 * and its caller read the same reason and remedy the process_audio tool gives, and the stable reason FFMPEG_MISSING in
 * the error's details (the SDK's code list has no "missing requirement" code; adding one is an SDK change).
 * Real fixture DB; the engine and the userData path are fakes (the test never writes the real userData).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let testDb: Database.Database;
let tmpDir: string | undefined;
const mockScratchUserData = path.join(os.tmpdir(), 'sas-579-userdata-unused');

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
const mockRunFfmpegCompress = jest.fn<(...args: unknown[]) => Promise<void>>();
jest.mock('../ffmpeg-compress', () => ({
  ...(jest.requireActual('../ffmpeg-compress') as Record<string, unknown>),
  runFfmpegCompress: (...args: unknown[]) => mockRunFfmpegCompress(...args),
}));

import { PluginHostImpl } from '../plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import { FFMPEG_MISSING_MESSAGE, FfmpegError } from '../ffmpeg-compress';
import { createTestDatabase, seedProject } from '../../../test/helpers/create-test-database';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN = '@signalsandsorcery/stems-generator';

describe('PluginHost.processAudio: compress without ffmpeg (#579)', () => {
  let input: string;
  let host: PluginHostImpl;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-579-'));
    input = path.join(tmpDir, 'in.wav');
    fs.writeFileSync(input, Buffer.from('RIFFfake'));
    testDb = await createTestDatabase();
    const project = seedProject(testDb, { tempo: 120 });
    host = new PluginHostImpl(PLUGIN, { projectId: project.id, generatorType: 'stems' });
    mockRunFfmpegCompress.mockReset();
  });
  afterEach(() => {
    testDb.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('throws a PluginError with the user-facing reason + remedy and details.reason FFMPEG_MISSING', async () => {
    mockRunFfmpegCompress.mockRejectedValue(new FfmpegError('FFMPEG_MISSING', FFMPEG_MISSING_MESSAGE));
    const err = await host.processAudio(input, [{ tool: 'compress' }]).then(
      () => null,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(PluginError);
    const pe = err as PluginError;
    expect(pe.code).toBe('ENGINE_ERROR');
    expect(pe.details).toEqual({ reason: 'FFMPEG_MISSING' });
    expect(pe.message).toContain(FFMPEG_MISSING_MESSAGE);
    expect(pe.message).toContain('https://signalsandsorcery.com/system-requirements/');
  });

  it('a bad parameter keeps VALIDATION_ERROR with its own reason', async () => {
    mockRunFfmpegCompress.mockRejectedValue(new FfmpegError('INVALID_PARAM', 'ratio out of range'));
    const err = (await host.processAudio(input, [{ tool: 'compress', params: { ratio: 50 } }]).catch((e: unknown) => e)) as PluginError;
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.details).toEqual({ reason: 'INVALID_PARAM' });
  });
});
