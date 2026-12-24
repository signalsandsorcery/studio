/**
 * @jest-environment node
 *
 * S-664: the arrangement pane's waveforms on a core project. A temp package holds `arrangement/media.json`
 * (sas-arrangement-media/1) and float stems under `stems/`; the reader keeps the app recipe's stem entries, overlays
 * this session's registrations, answers the legacy `{key, loopFrames, sampleRate, levels}` / `{key, same}` shape
 * filtered to the document's variants, and caches the peaks in the machine's folder: nothing is written inside the
 * package.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** The open core project and its arrangement, for the IPC door (coreIpcPeaks). */
const mockCore: { state: { id: string; path: string } | null; doc: unknown; userData: string } = { state: null, doc: null, userData: '/nonexistent' };
jest.mock('../../core-project-state', () => ({ getCurrentCoreProject: () => mockCore.state }));
jest.mock('../../core-arrangement-doc', () => ({
  readCoreArrangement: async () => (mockCore.doc ? { ok: true, data: { doc: mockCore.doc } } : { ok: false, absence: 'none', error: 'none', errorCode: 'NO_ARRANGEMENT' }),
}));
jest.mock('../../../../shared/paths', () => {
  const actual = jest.requireActual('../../../../shared/paths') as Record<string, unknown>;
  return { ...actual, getConsistentUserDataPath: () => mockCore.userData };
});

import { coreIpcPeaks, coreArrangementPeaks, coreStemPeaksPath, readCoreMediaStems, resolveInPackage } from '../core-stem-peaks';
import { writeWavFile } from './arranger-stem-fixtures';

const RECIPE = 'sas-app/arranger-stem-v1';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_C = 'c'.repeat(64);

let pkg: string;
let cache: string;

/** Every file under `dir` with its size and mtime (the package must be byte-for-byte untouched). */
function listing(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = fs.statSync(p);
        out.push(`${path.relative(dir, p)}|${st.size}|${st.mtimeMs}`);
      }
    }
  };
  walk(dir);
  return out.sort();
}

function stem(sha: string, frames: number, peak: number): string {
  const samples = new Float64Array(frames * 2);
  samples[0] = peak;
  samples[1] = -peak;
  const file = path.join(pkg, 'stems', `${sha}.wav`);
  writeWavFile(file, samples, 2, 48000, 'float32');
  return file;
}

function entry(sceneId: string, trackId: string, cyclic: string | null, recipe = RECIPE): Record<string, unknown> {
  return {
    appliedTrimDb: 0,
    basis: 'd'.repeat(64),
    edgeRenders: false,
    key: '',
    kind: 'stem',
    rate: 48000,
    recipe,
    renderLaw: 1,
    renderOptions: {},
    roles: { cold: null, cyclic, tail: null },
    sceneId,
    tailFrames: 0,
    trackId,
  };
}

function writeMedia(entries: Array<Record<string, unknown>>, schema = 'sas-arrangement-media/1'): void {
  fs.mkdirSync(path.join(pkg, 'arrangement'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'arrangement', 'media.json'), JSON.stringify({ entries, schema }));
}

const doc = { variants: { v1: { sceneId: 'scene-1', layers: { 'track-a': {}, 'track-b': {} } } } };

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 's664-'));
  pkg = path.join(root, 'Song.sasproject');
  cache = path.join(root, 'userData', 'core-stem-peaks');
  fs.mkdirSync(path.join(pkg, 'stems'), { recursive: true });
  mockCore.state = null;
  mockCore.doc = null;
  mockCore.userData = path.join(root, 'userData');
});
afterEach(() => {
  fs.rmSync(path.dirname(pkg), { recursive: true, force: true });
});

describe('the media index reader', () => {
  it("keeps the app recipe's stem entries; another recipe, an edge, a stem with no cyclic, a foreign schema are not read", () => {
    writeMedia([
      entry('scene-1', 'track-a', `stems/${SHA_A}.wav`),
      entry('scene-1', 'track-b', `stems/${SHA_B}.wav`, 'arranger-stem/3'),
      { ...entry('scene-1', 'track-c', `stems/${SHA_C}.wav`), kind: 'edge' },
      entry('scene-1', 'track-d', null),
    ]);
    expect([...readCoreMediaStems(pkg, RECIPE)]).toEqual([[`scene-1\u0000track-a`, { looped: `stems/${SHA_A}.wav`, drawn: `stems/${SHA_A}.wav` }]]);
    writeMedia([entry('scene-1', 'track-a', `stems/${SHA_A}.wav`)], 'sas-arrangement-media/2');
    expect(readCoreMediaStems(pkg, RECIPE).size).toBe(0);
    fs.rmSync(path.join(pkg, 'arrangement'), { recursive: true });
    expect(readCoreMediaStems(pkg, RECIPE).size).toBe(0);
  });

  it('a path that leaves the package is refused', () => {
    stem(SHA_A, 16, 0.1);
    expect(resolveInPackage(pkg, `stems/${SHA_A}.wav`)).toBe(fs.realpathSync(path.join(pkg, 'stems', `${SHA_A}.wav`)));
    expect(resolveInPackage(pkg, `stems/${SHA_B}.wav`)).toBeNull(); // not there
    expect(resolveInPackage(pkg, '../elsewhere.wav')).toBeNull();
    expect(resolveInPackage(pkg, '/etc/passwd')).toBeNull();
  });

  it('the sidecar is named by the stem content address, in the machine cache', () => {
    expect(coreStemPeaksPath(path.join(pkg, 'stems', `${SHA_A}.wav`), cache)).toBe(path.join(cache, `${SHA_A}.peaks`));
    // S-667: a name that is not a content address has no cache key (never a hash of its path).
    expect(coreStemPeaksPath(path.join(pkg, 'stems', 'kick.wav'), cache)).toBeNull();
    expect(coreStemPeaksPath(path.join(pkg, 'stems', `${SHA_A.toUpperCase()}.wav`), cache)).toBeNull();
  });
});

describe('arrangement:getPeaks on core', () => {
  it('answers the legacy shape for the variants layers, caches outside the package, and a held key is same', async () => {
    stem(SHA_A, 4096, 0.5);
    stem(SHA_B, 2048, 0.25);
    writeMedia([entry('scene-1', 'track-a', `stems/${SHA_A}.wav`), entry('scene-9', 'track-z', `stems/${SHA_B}.wav`)]);
    const before = listing(pkg);

    const r = await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc, session: new Map(), req: {}, sidecarDir: cache });
    expect(Object.keys(r.tracks)).toEqual(['track-a']); // track-z is in no variant
    const a = r.tracks['track-a'] as { key: string; loopFrames: number; sampleRate: number; levels: Array<{ samplesPerPeak: number; max: Float32Array }> };
    expect(a).toMatchObject({ loopFrames: 4096, sampleRate: 48000 });
    expect(a.levels.map((l) => l.samplesPerPeak)).toEqual([64, 256, 1024, 4096]); // the lanes stop at 64
    expect(a.levels[0]?.max[0]).toBeCloseTo(0.5, 6);

    // Nothing inside the package changed; the sidecar is in the machine cache.
    expect(listing(pkg)).toEqual(before);
    expect(fs.existsSync(path.join(cache, `${SHA_A}.peaks`))).toBe(true);

    const again = await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc, session: new Map(), req: { have: { 'track-a': a.key } }, sidecarDir: cache });
    expect(again.tracks).toEqual({ 'track-a': { key: a.key, same: true } });

    const fine = await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc, session: new Map(), req: { fine: true, trackIds: ['track-a'] }, sidecarDir: cache });
    expect((fine.tracks['track-a'] as { levels: Array<{ samplesPerPeak: number }> }).levels[0]?.samplesPerPeak).toBe(16);
    expect(listing(pkg)).toEqual(before);
  });

  it("this session's registrations overlay the index (a stem not committed yet), and replace a stale entry", async () => {
    stem(SHA_A, 1024, 0.5);
    stem(SHA_B, 2048, 0.75);
    writeMedia([entry('scene-1', 'track-a', `stems/${SHA_A}.wav`)]);
    const session = new Map([
      [`scene-1\u0000track-a`, `stems/${SHA_B}.wav`],
      [`scene-1\u0000track-b`, `stems/${SHA_A}.wav`],
    ]);
    const r = await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc, session, req: {}, sidecarDir: cache });
    expect(Object.keys(r.tracks).sort()).toEqual(['track-a', 'track-b']);
    expect((r.tracks['track-a'] as { loopFrames: number }).loopFrames).toBe(2048);
    expect((r.tracks['track-b'] as { loopFrames: number }).loopFrames).toBe(1024);
  });

  it('a layer that rings past its scene is drawn by its first round, not by the one that loops with the ring in it', async () => {
    const [looped, first] = [`stems/${SHA_A}.wav`, `stems/${SHA_B}.wav`];
    stem(SHA_A, 4096, 0.5);
    stem(SHA_B, 4096, 0.25);
    stem(SHA_C, 4096, 0.125);
    const ringing = entry('scene-1', 'track-a', looped);
    writeMedia([{ ...ringing, roles: { cyclic: looped, cold: first, tail: `stems/${SHA_C}.wav` } }]);
    const drawn = async (session: Array<[string, string]>) => {
      const { tracks } = await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc, session: new Map(session), req: {}, sidecarDir: cache });
      return (tracks['track-a'] as { levels: Array<{ max: Float32Array }> }).levels[0]?.max[0];
    };
    expect(await drawn([])).toBeCloseTo(0.25, 6);
    // Rendered in this session and saved since.
    expect(await drawn([[`scene-1\u0000track-a`, looped]])).toBeCloseTo(0.25, 6);
    // Rendered again and not saved yet.
    expect(await drawn([[`scene-1\u0000track-a`, `stems/${SHA_C}.wav`]])).toBeCloseTo(0.125, 6);
  });

  it('no arrangement, or a stem file that is gone: no peaks for it (never an error)', async () => {
    writeMedia([entry('scene-1', 'track-a', `stems/${SHA_A}.wav`)]);
    expect(await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc: null, session: new Map(), req: {}, sidecarDir: cache })).toEqual({ tracks: {} });
    expect(await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc, session: new Map(), req: {}, sidecarDir: cache })).toEqual({ tracks: {} });
  });
});

describe('the IPC door (coreIpcPeaks)', () => {
  it("reads the open project's package and arrangement; the cache goes to <userData>/core-stem-peaks", async () => {
    stem(SHA_A, 1024, 0.5);
    writeMedia([entry('scene-1', 'track-a', `stems/${SHA_A}.wav`)]);
    expect(await coreIpcPeaks({})).toEqual({ tracks: {} }); // no core project
    mockCore.state = { id: `core:${pkg}`, path: pkg };
    expect(await coreIpcPeaks({})).toEqual({ tracks: {} }); // no arrangement yet
    mockCore.doc = doc;
    const before = listing(pkg);
    const r = await coreIpcPeaks({});
    expect(Object.keys(r.tracks)).toEqual(['track-a']);
    expect(fs.existsSync(path.join(mockCore.userData, 'core-stem-peaks', `${SHA_A}.peaks`))).toBe(true);
    expect(listing(pkg)).toEqual(before);
  });
});

describe('S-667 hardening', () => {
  it('a stem symlinked out of the package is refused (realpath of root and stem, re-checked)', async () => {
    const outside = path.join(path.dirname(pkg), 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const samples = new Float64Array(1024 * 2);
    samples[0] = 0.9;
    const target = path.join(outside, 'secret.wav');
    writeWavFile(target, samples, 2, 48000, 'float32');
    fs.symlinkSync(target, path.join(pkg, 'stems', `${SHA_A}.wav`));
    writeMedia([entry('scene-1', 'track-a', `stems/${SHA_A}.wav`)]);
    expect(resolveInPackage(pkg, `stems/${SHA_A}.wav`)).toBeNull();
    // A symlinked stems/ folder leaving the package is refused the same way.
    fs.rmSync(path.join(pkg, 'stems'), { recursive: true });
    fs.symlinkSync(outside, path.join(pkg, 'stems'));
    fs.renameSync(target, path.join(outside, `${SHA_B}.wav`));
    writeMedia([entry('scene-1', 'track-a', `stems/${SHA_B}.wav`)]);
    expect(resolveInPackage(pkg, `stems/${SHA_B}.wav`)).toBeNull();
    expect(await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc, session: new Map(), req: {}, sidecarDir: cache })).toEqual({ tracks: {} });
    expect(fs.existsSync(cache)).toBe(false);
  });

  it('a package reached through a symlink still reads its own stems', async () => {
    stem(SHA_A, 1024, 0.5);
    writeMedia([entry('scene-1', 'track-a', `stems/${SHA_A}.wav`)]);
    const alias = path.join(path.dirname(pkg), 'alias.sasproject');
    fs.symlinkSync(pkg, alias);
    const r = await coreArrangementPeaks({ packagePath: alias, recipe: RECIPE, doc, session: new Map(), req: {}, sidecarDir: cache });
    expect(Object.keys(r.tracks)).toEqual(['track-a']);
  });

  it('a stem whose file name is not a content address is skipped (nothing cached)', async () => {
    const samples = new Float64Array(1024 * 2);
    writeWavFile(path.join(pkg, 'stems', 'kick.wav'), samples, 2, 48000, 'float32');
    writeMedia([entry('scene-1', 'track-a', 'stems/kick.wav')]);
    expect(await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc, session: new Map(), req: {}, sidecarDir: cache })).toEqual({ tracks: {} });
    expect(fs.existsSync(cache)).toBe(false);
  });

  it("a long stem's first peaks never hold the event loop: timers run while it is computed", async () => {
    stem(SHA_A, 65_536 * 8, 0.5); // eight chunks
    writeMedia([entry('scene-1', 'track-a', `stems/${SHA_A}.wav`)]);
    let ticks = 0;
    let done = false;
    const tick = (): void => {
      ticks++;
      if (!done) setImmediate(tick);
    };
    setImmediate(tick);
    const r = await coreArrangementPeaks({ packagePath: pkg, recipe: RECIPE, doc, session: new Map(), req: {}, sidecarDir: cache });
    done = true;
    expect((r.tracks['track-a'] as { loopFrames: number }).loopFrames).toBe(65_536 * 8);
    expect(ticks).toBeGreaterThanOrEqual(8); // the loop ran between every chunk
  });
});
