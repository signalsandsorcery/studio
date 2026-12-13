/**
 * SampleIngestionService.importSingleFile — the structural import outcome
 * (S-015). The `onResolved` callback is fired by the branch that resolved the
 * file: the md5 match (existing row, nothing stored) reports duplicate=true;
 * creating the row reports duplicate=false. Real temp files and real md5;
 * only the library DB service, MIR and the user-data path are faked.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  getSampleIngestionService,
  resetSampleIngestionService,
  type SampleImportOutcome,
} from '../sample-ingestion-service';

const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-import-outcome-'));

jest.mock('../../../shared/paths', () => ({
  getConsistentUserDataPath: () => `${mockRoot}/user-data`,
  getSamplePacksDir: () => `${mockRoot}/user-data/sample-packs`,
}));

jest.mock('../audio-feature-service', () => ({
  extractAudioFeatures: async () => ({ success: false, error: 'no MIR in this test' }),
}));

/** md5 → row: the library's dedup index. */
const mockRows = new Map<string, { id: string; md5Hash: string; filename: string }>();
const mockCreate = jest.fn();

jest.mock('../sample-library-service', () => ({
  getSampleLibraryService: () => ({
    getSampleByMd5Hash: (md5: string) => mockRows.get(md5) ?? null,
    createSample: (params: { md5Hash: string; filename: string }) => {
      mockCreate(params);
      const row = { id: `row-${mockRows.size + 1}`, md5Hash: params.md5Hash, filename: params.filename };
      mockRows.set(params.md5Hash, row);
      return row;
    },
  }),
}));

function writeFile(name: string, bytes: string): string {
  const file = path.join(mockRoot, 'incoming', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

describe('importSingleFile — onResolved outcome', () => {
  beforeEach(() => {
    mockRows.clear();
    mockCreate.mockClear();
    resetSampleIngestionService();
  });

  afterAll(() => {
    fs.rmSync(mockRoot, { recursive: true, force: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reports duplicate=false when it creates the row, duplicate=true on an md5 match', async () => {
    const svc = getSampleIngestionService();
    const outcomes: SampleImportOutcome[] = [];
    const record = (o: SampleImportOutcome): void => {
      outcomes.push(o);
    };

    const first = await svc.importSingleFile(writeFile('beat.wav', 'RIFF-beat'), undefined, record);
    // Same bytes under another name: the library already has it.
    const second = await svc.importSingleFile(writeFile('beat (copy).wav', 'RIFF-beat'), undefined, record);

    expect(first?.id).toBe('row-1');
    expect(second?.id).toBe('row-1');
    expect(outcomes).toEqual([{ duplicate: false }, { duplicate: true }]);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('never reports for a file that did not resolve (missing → null)', async () => {
    const svc = getSampleIngestionService();
    const onResolved = jest.fn();
    const result = await svc.importSingleFile(path.join(mockRoot, 'nope.wav'), undefined, onResolved);
    expect(result).toBeNull();
    expect(onResolved).not.toHaveBeenCalled();
  });

  it('existing callers without the callback behave as before', async () => {
    const svc = getSampleIngestionService();
    const created = await svc.importSingleFile(writeFile('hat.wav', 'RIFF-hat'));
    const again = await svc.importSingleFile(writeFile('hat2.wav', 'RIFF-hat'));
    expect(created?.id).toBe('row-1');
    expect(again?.id).toBe('row-1');
  });
});
