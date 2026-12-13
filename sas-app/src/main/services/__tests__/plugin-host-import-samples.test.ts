/**
 * PluginHost.importSamples → `samples[]` (SDK 3.18.0, S-015).
 *
 * Steve loaded a loop in the Loops panel and nothing landed: the import
 * resolved to a library sample (new, or "File already in library") but the
 * panel had no id to fit and place. The result now carries one entry per
 * resolved file, in input order, with a STRUCTURAL `duplicate` flag reported
 * by the ingestion branch that resolved it (md5 match vs. new row).
 *
 * The mixin is exercised on a bare base class; only the ingestion service is
 * faked (a stateful content-addressed library, like the real md5 dedup).
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

import type { PluginHostImplCore } from '../plugin-host-impl';
import type { SampleImportOutcome } from '../sample-ingestion-service';
import { SampleMethods } from '../plugin-host-mixins/samples';

jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: jest.fn(() => []) },
}));

/** path → file content ("md5"); absent = the file does not exist. */
const mockFiles = new Map<string, string>();
/** Paths whose import throws (unexpected failure inside the service). */
const mockThrows = new Set<string>();
/** content → library sample id (the md5 dedup index). */
const mockLibrary = new Map<string, string>();
let mockNextId = 0;

jest.mock('../sample-ingestion-service', () => ({
  getSampleIngestionService: () => ({
    importSingleFile: async (
      filePath: string,
      _metadata: unknown,
      onResolved?: (outcome: SampleImportOutcome) => void
    ): Promise<{ id: string } | null> => {
      await new Promise<void>((r) => setTimeout(r, (filePath.length * 7) % 5)); // uneven latency
      if (mockThrows.has(filePath)) throw new Error('decoder exploded');
      const content = mockFiles.get(filePath);
      if (content === undefined) return null; // missing / unreadable → skipped
      const existing = mockLibrary.get(content);
      if (existing) {
        onResolved?.({ duplicate: true });
        return { id: existing };
      }
      const id = `sample-${++mockNextId}`;
      mockLibrary.set(content, id);
      onResolved?.({ duplicate: false });
      return { id };
    },
  }),
}));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyCtor = new (...args: any[]) => PluginHostImplCore;
const Host = SampleMethods(class {} as unknown as AnyCtor);

describe('importSamples → samples[] (SDK 3.18.0)', () => {
  let host: InstanceType<typeof Host>;

  beforeEach(() => {
    mockFiles.clear();
    mockThrows.clear();
    mockLibrary.clear();
    mockNextId = 0;
    host = new Host();
  });

  it('a new file: counted as imported, one entry with duplicate=false', async () => {
    mockFiles.set('/loops/beat.wav', 'beat-bytes');
    const result = await host.importSamples(['/loops/beat.wav']);
    expect(result).toEqual({
      imported: 1,
      skipped: 0,
      errors: [],
      samples: [{ id: 'sample-1', sourcePath: '/loops/beat.wav', duplicate: false }],
    });
  });

  it('a duplicate (content already in the library): still imported, returns the EXISTING id with duplicate=true', async () => {
    mockFiles.set('/loops/beat.wav', 'beat-bytes');
    mockFiles.set('/Desktop/beat copy.wav', 'beat-bytes');
    await host.importSamples(['/loops/beat.wav']);
    const again = await host.importSamples(['/loops/beat.wav', '/Desktop/beat copy.wav']);
    expect(again.imported).toBe(2);
    expect(again.samples).toEqual([
      { id: 'sample-1', sourcePath: '/loops/beat.wav', duplicate: true },
      { id: 'sample-1', sourcePath: '/Desktop/beat copy.wav', duplicate: true },
    ]);
  });

  it('errors and skips get no entry; imported/skipped/errors keep their meaning', async () => {
    mockFiles.set('/loops/ok.wav', 'ok');
    mockThrows.add('/loops/bad.wav');
    const result = await host.importSamples(['/loops/missing.wav', '/loops/bad.wav', '/loops/ok.wav']);
    expect(result.imported).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.errors).toEqual(['/loops/bad.wav: decoder exploded']);
    expect(result.samples).toEqual([{ id: 'sample-1', sourcePath: '/loops/ok.wav', duplicate: false }]);
  });

  it('keeps input order across new, duplicate, skipped and failed files', async () => {
    mockFiles.set('/a/one.wav', 'one');
    mockFiles.set('/a/two.wav', 'two');
    mockFiles.set('/a/one-again.wav', 'one');
    mockFiles.set('/a/three.wav', 'three');
    mockThrows.add('/a/broken.wav');
    const result = await host.importSamples([
      '/a/three.wav', '/a/one.wav', '/a/gone.wav', '/a/broken.wav', '/a/one-again.wav', '/a/two.wav',
    ]);
    expect(result.samples?.map((s) => [s.sourcePath, s.id, s.duplicate])).toEqual([
      ['/a/three.wav', 'sample-1', false],
      ['/a/one.wav', 'sample-2', false],
      ['/a/one-again.wav', 'sample-2', true],
      ['/a/two.wav', 'sample-3', false],
    ]);
    expect(result).toMatchObject({ imported: 4, skipped: 1 });
    expect(result.errors).toHaveLength(1);
  });

  it('nothing resolved → an empty samples array (present, so hosts ≥3.18.0 are detectable)', async () => {
    const result = await host.importSamples(['/nope.wav']);
    expect(result).toEqual({ imported: 0, skipped: 1, errors: [], samples: [] });
  });
});
