/**
 * S-512 (D-384, Steve: "Accept, clear message (Recommended)"): on a core project the engine refuses a preview file
 * over its 32 MiB decoded cap by name (`errorCode: 'FILE_TOO_LONG_FOR_PREVIEW'`, lab 7136825). The samples panel
 * (PluginHost.previewSample) and the agent's sample_preview tool say so in Steve's sentence; every other load failure,
 * and the C++ engine (which never sends the code), behave as before.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import Database from 'better-sqlite3';

let testDb: Database.Database;

jest.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  BrowserWindow: { getAllWindows: () => [] },
}));

const mockEngine = {
  previewStopAndReset: jest.fn(async () => ({ ok: true })),
  previewLoadFile: jest.fn(async (): Promise<unknown> => ({ ok: true, data: { success: true } })),
  previewPlay: jest.fn(async () => ({ ok: true })),
  deckGetState: jest.fn(async () => ({ ok: true, data: { state: 'stopped' } })),
};
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => mockEngine),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1', name: 'P' }) },
}));
jest.mock('../../services/preview-quantize', () => ({
  cancelPendingPreviewStart: () => undefined,
  deferPreviewStart: () => undefined,
  secondsUntilNextBoundary: () => 0,
}));

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { sample_preview } from '../sample-tools';
import { SampleMethods } from '../../services/plugin-host-mixins/samples';
import type { PluginHostImplCore } from '../../services/plugin-host-impl';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import {
  FILE_TOO_LONG_FOR_PREVIEW,
  PREVIEW_TOO_LONG_MESSAGE,
  previewTooLong,
} from '../../services/preview-file-too-long';
import { createTestDatabase } from '../../../test/helpers/create-test-database';

/** The core's answer for a file over the cap (bounce.rs LoadFail::reply). */
const CORE_TOO_LONG = {
  ok: true,
  data: {
    success: false,
    errorMessage: 'File too long for the player: 40000000 bytes decoded, the limit is 33554432 (about 95 s of stereo at 44.1 kHz)',
    errorCode: FILE_TOO_LONG_FOR_PREVIEW,
    decodedBytes: 40_000_000,
    limit: 33_554_432,
  },
};
/** C++ (and the core for any other failure): no code. */
const PLAIN_FAILURE = { ok: true, data: { success: false, errorMessage: 'Failed to load file' } };

class FakeCore {
  pluginId = '@signalsandsorcery/loops';
  projectId = 'p1';
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCtor = new (...args: any[]) => PluginHostImplCore;
const Host = SampleMethods(FakeCore as unknown as AnyCtor);

let tmpDir: string;
let wav: string;

beforeEach(async () => {
  jest.clearAllMocks();
  testDb = await createTestDatabase();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-s512-preview-'));
  wav = path.join(tmpDir, 'long_pad.wav');
  await fs.writeFile(wav, 'RIFF');
  mockEngine.previewLoadFile.mockResolvedValue({ ok: true, data: { success: true } });
});

afterEach(async () => {
  testDb.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('previewTooLong (the refusal reader)', () => {
  it("reads the core's result shape, and an RPC error carrying the code", () => {
    expect(previewTooLong(CORE_TOO_LONG)).toEqual({ decodedBytes: 40_000_000, limit: 33_554_432 });
    expect(
      previewTooLong({ ok: false, errorCode: FILE_TOO_LONG_FOR_PREVIEW, details: { decodedBytes: 5, limit: 4 } }),
    ).toEqual({ decodedBytes: 5, limit: 4 });
  });

  it('is null for success, a plain failure, an unrelated code and nothing', () => {
    expect(previewTooLong({ ok: true, data: { success: true } })).toBeNull();
    expect(previewTooLong(PLAIN_FAILURE)).toBeNull();
    expect(previewTooLong({ ok: false, errorCode: 'ENGINE_BUSY_RENDERING', error: 'busy' })).toBeNull();
    expect(previewTooLong(undefined)).toBeNull();
  });
});

describe('sample_preview (the agent tool)', () => {
  it("answers a too-long refusal with Steve's sentence, not retryable, and never plays", async () => {
    mockEngine.previewLoadFile.mockResolvedValue(CORE_TOO_LONG);
    const result = await sample_preview.handler({ path: wav });
    expect(result.success).toBe(false);
    expect(result.message).toBe(PREVIEW_TOO_LONG_MESSAGE);
    expect(result.error).toBe(FILE_TOO_LONG_FOR_PREVIEW);
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(result.remediation?.reason).toBe(PREVIEW_TOO_LONG_MESSAGE);
    expect(result.remediation?.retryable).toBe(false);
    expect(mockEngine.previewPlay).not.toHaveBeenCalled();
  });

  it('a plain load failure is unchanged (engine_unreachable, "Preview load failed")', async () => {
    mockEngine.previewLoadFile.mockResolvedValue({ ok: false, error: 'boom' });
    const result = await sample_preview.handler({ path: wav });
    expect(result.success).toBe(false);
    expect(result.message).toBe('Preview load failed');
    expect(result.remediation?.category).toBe('engine_unreachable');
  });

  it('a successful preview still plays', async () => {
    const result = await sample_preview.handler({ path: wav });
    expect(result.success).toBe(true);
    expect(mockEngine.previewPlay).toHaveBeenCalled();
  });
});

describe('PluginHost.previewSample (the samples panel)', () => {
  it("throws Steve's sentence with reason FILE_TOO_LONG_FOR_PREVIEW and the sizes, and never plays", async () => {
    mockEngine.previewLoadFile.mockResolvedValue(CORE_TOO_LONG);
    const host = new Host();
    const err = await host.previewSample(wav).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PluginError);
    expect((err as PluginError).message).toBe(PREVIEW_TOO_LONG_MESSAGE);
    expect((err as PluginError).code).toBe('INVALID_FORMAT');
    expect((err as PluginError).details).toEqual({
      reason: FILE_TOO_LONG_FOR_PREVIEW,
      decodedBytes: 40_000_000,
      limit: 33_554_432,
    });
    expect(mockEngine.previewPlay).not.toHaveBeenCalled();
  });

  it('a plain failure is unchanged (ENGINE_ERROR "Failed to load preview file")', async () => {
    mockEngine.previewLoadFile.mockResolvedValue(PLAIN_FAILURE);
    const host = new Host();
    await expect(host.previewSample(wav)).rejects.toMatchObject({
      code: 'ENGINE_ERROR',
      message: 'Failed to load preview file',
    });
  });
});
