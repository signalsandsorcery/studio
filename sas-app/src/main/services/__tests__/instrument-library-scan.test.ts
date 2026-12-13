/**
 * @jest-environment node
 *
 * S-223 / 2B (D-094): the instrument pack scan, done and cached in main. It must equal the plugin's own
 * walk (sas-instrument-plugin `walkLibrary`, which builds the same library from it): the same walker
 * as listAudioFiles (flat in walk order, folders first-seen), the same skip rules, prompts as read,
 * manifests trimmed but never validated. Cached per pack version (or the category dirs' mtimes),
 * single-flight, `refresh` rescans. Real files in a temp dir.
 */
import * as fsSync from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  resetInstrumentLibraryScanCache,
  scanInstrumentLibrary,
  scanInstrumentLibraryUncached,
  trimManifest,
  walkAudioFiles,
} from '../instrument-library-scan';
import type { InstrumentLibraryScan } from '../../../shared/types/plugin-sdk.types';
import { toPosixPath } from '../../../shared/paths';

let root: string;

function put(rel: string, content = 'x'): void {
  const full = path.join(root, rel);
  fsSync.mkdirSync(path.dirname(full), { recursive: true });
  fsSync.writeFileSync(full, content);
}

const manifest = (id: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schema_version: 1,
    instrument_id: id,
    category_display: 'Plucks',
    open_ended: true,
    prompt: `a ${id}`,
    zones: [{ sample: 'zones/060.flac', root_midi: 60, min_midi: 0, max_midi: 127 }],
    negative_prompt: 'noise',
    sources: [{ big: 'payload' }],
    ...extra,
  });

beforeEach(() => {
  resetInstrumentLibraryScanCache();
  // Posix, as the host hands pack roots to plugins (getUserSampleRoots): the shape on every OS.
  root = toPosixPath(fsSync.mkdtempSync(path.join(os.tmpdir(), 's223-pack-')));
  put('_pack-version.json', JSON.stringify({ version: '3.0.1' }));
  put('plucks/p1.wav');
  put('plucks/p1.txt', '  bright pluck \n');
  put('plucks/p2.flac');
  put('plucks/hand-test/sources/a.wav');
  put('plucks/hand-test/manifest.json', manifest('hand-test'));
  put('keys/multi/zones/060.flac');
  put('keys/multi/zones/072.flac');
  put('keys/multi/manifest.json', manifest('multi', { schema_version: 2 })); // not validated here
  put('keys/bad/zones/x.wav');
  put('keys/bad/manifest.json', '{ not json');
  put('keys/nomani/zones/y.wav');
  put('keys/arr/zones/z.wav');
  put('keys/arr/manifest.json', '[1, 2]');
  put('_failures/z/zones/q.wav'); // _-prefix: skipped
  put('plucks/_old/w.wav'); // _-prefix: skipped
  put('root.wav'); // 1 segment: ignored
  put('plucks/readme.md'); // not audio
});

afterEach(() => {
  fsSync.rmSync(root, { recursive: true, force: true });
});

/** The plugin's walkLibrary, replicated over the host's walker and reads (manifests trimmed for comparison). */
async function referenceWalk(r: string): Promise<Omit<InstrumentLibraryScan, 'version'>> {
  const samplePaths = await walkAudioFiles(r, ['.wav', '.flac'], true);
  const flatSpecs: Array<{ categoryId: string; filename: string }> = [];
  const folders = new Set<string>();
  for (const p of samplePaths) {
    const rel = p.startsWith(`${r}/`) ? p.slice(r.length + 1) : null;
    if (!rel) continue;
    const seg = rel.split('/').filter(Boolean);
    if (seg.length < 2 || seg.some((s) => s.startsWith('_'))) continue;
    if (seg.length === 2) flatSpecs.push({ categoryId: seg[0], filename: seg[1] });
    else folders.add(`${seg[0]}/${seg[1]}`);
  }
  const read = (f: string): string | null => (fsSync.existsSync(f) ? fsSync.readFileSync(f, 'utf8') : null);
  return {
    root: r,
    flat: flatSpecs.map(({ categoryId, filename }) => ({
      categoryId,
      filename,
      prompt: read(path.join(r, categoryId, `${filename.replace(/\.(wav|flac)$/i, '')}.txt`)),
    })),
    folders: [...folders].map((key) => {
      const [categoryId, subdir] = key.split('/');
      const raw = read(path.join(r, categoryId, subdir, 'manifest.json'));
      if (raw === null) return { categoryId, subdir, manifest: null, error: 'no readable manifest.json' };
      try {
        return { categoryId, subdir, manifest: trimManifest(JSON.parse(raw)) };
      } catch (err) {
        return { categoryId, subdir, manifest: null, error: (err as Error).message };
      }
    }),
  };
}

describe('the scan equals the plugin’s walk', () => {
  it('same entries, same order, same prompts and manifests', async () => {
    const scan = await scanInstrumentLibraryUncached(root);
    expect(scan.version).toBe('3.0.1');
    expect({ root: scan.root, flat: scan.flat, folders: scan.folders }).toEqual(await referenceWalk(root));
    // The rules, spelled out:
    expect(scan.flat.map((f) => `${f.categoryId}/${f.filename}`).sort()).toEqual(['plucks/p1.wav', 'plucks/p2.flac']);
    expect(scan.flat.find((f) => f.filename === 'p1.wav')?.prompt).toBe('  bright pluck \n'); // as read: the plugin trims
    expect(scan.flat.find((f) => f.filename === 'p2.flac')?.prompt).toBeNull();
    expect(scan.folders.map((f) => `${f.categoryId}/${f.subdir}`).sort()).toEqual(['keys/arr', 'keys/bad', 'keys/multi', 'keys/nomani', 'plucks/hand-test']);
  });

  it('a manifest is trimmed to the used fields but copied verbatim — never validated', async () => {
    const scan = await scanInstrumentLibraryUncached(root);
    const byKey = new Map(scan.folders.map((f) => [`${f.categoryId}/${f.subdir}`, f]));
    expect(byKey.get('keys/multi')?.manifest).toEqual({
      schema_version: 2, // kept as-is: the plugin rejects it, not the host
      instrument_id: 'multi',
      category_display: 'Plucks',
      open_ended: true,
      prompt: 'a multi',
      zones: [{ sample: 'zones/060.flac', root_midi: 60, min_midi: 0, max_midi: 127 }],
    });
    expect(byKey.get('keys/bad')).toMatchObject({ manifest: null, error: expect.any(String) });
    expect(byKey.get('keys/nomani')).toEqual({ categoryId: 'keys', subdir: 'nomani', manifest: null, error: 'no readable manifest.json' });
    expect(byKey.get('keys/arr')?.manifest).toBeNull(); // not an object: nothing the plugin could use
  });

  it('listAudioFiles and the scan share one walker (one order)', async () => {
    const walked = await walkAudioFiles(root, ['.wav', '.flac'], true);
    const flatOrder = walked.filter((p) => p.slice(root.length + 1).split('/').length === 2 && !p.includes('/_')).map((p) => path.basename(p));
    const scan = await scanInstrumentLibraryUncached(root);
    expect(scan.flat.map((f) => f.filename)).toEqual(flatOrder);
  });
});

describe('the cache in main', () => {
  it('the same pack version is answered from the cache; a version bump or refresh scans again', async () => {
    const first = await scanInstrumentLibrary(root);
    put('plucks/p3.wav'); // a new instrument, same version
    const second = await scanInstrumentLibrary(root);
    expect(second.flat.map((f) => f.filename)).toEqual(first.flat.map((f) => f.filename)); // cached
    const refreshed = await scanInstrumentLibrary(root, { refresh: true });
    expect(refreshed.flat.map((f) => f.filename)).toContain('p3.wav');
    put('plucks/p4.wav');
    put('_pack-version.json', JSON.stringify({ version: '3.0.2' }));
    const bumped = await scanInstrumentLibrary(root);
    expect(bumped.version).toBe('3.0.2');
    expect(bumped.flat.map((f) => f.filename)).toContain('p4.wav');
  });

  it('a pack without a version: a changed category directory scans again', async () => {
    fsSync.rmSync(path.join(root, '_pack-version.json'));
    const first = await scanInstrumentLibrary(root);
    expect(first.version).toBe('');
    put('plucks/p5.wav');
    const later = new Date(Date.now() + 60_000);
    fsSync.utimesSync(path.join(root, 'plucks'), later, later);
    const again = await scanInstrumentLibrary(root);
    expect(again.flat.map((f) => f.filename)).toContain('p5.wav');
  });

  it('concurrent first calls share one walk', async () => {
    const readdir = jest.spyOn(fsSync.promises, 'readdir');
    try {
      await Promise.all([scanInstrumentLibrary(root), scanInstrumentLibrary(root), scanInstrumentLibrary(root)]);
      const walksOfPlucks = readdir.mock.calls.filter((c) => String(c[0]) === path.join(root, 'plucks') && typeof c[1] === 'object').length;
      expect(walksOfPlucks).toBe(1);
    } finally {
      readdir.mockRestore();
    }
  });

  it('a trailing slash is the same root (one cache entry); the answer names the root asked about', async () => {
    const a = await scanInstrumentLibrary(`${root}/`);
    const b = await scanInstrumentLibrary(root);
    expect(a.root).toBe(`${root}/`);
    expect(b.root).toBe(root);
    expect(b.flat).toEqual(a.flat);
  });
});
