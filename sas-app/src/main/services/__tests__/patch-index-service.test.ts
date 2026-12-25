/**
 * PatchIndexService coverage: pack loading, local-library hash intersection,
 * two-stage ranking, probe weighting, shuffle sampling, and state resolution.
 *
 * Uses a real (tiny) synthetic pack + real fxp files on disk — no mocks of the
 * filesystem or codec layers (per the seed-data-over-mocks discipline).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getPatchIndexService, PatchIndexService, resetPatchIndexServiceForTests } from '../patch-index-service';
import { buildFxp, decodePluginStateB64 } from '../surge-state-wrapper';

const DIMS = 4;

function norm(v: number[]): number[] {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

function f32(rows: number[][]): Buffer {
  const arr = new Float32Array(rows.flat());
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

interface Fixture {
  packDir: string;
  libDir: string;
  chunks: Record<string, Buffer>;
}

function buildFixture(root: string): Fixture {
  const packDir = path.join(root, 'pack');
  const libDir = path.join(root, 'surge-lib', 'patches_factory', 'Basses');
  fs.mkdirSync(packDir, { recursive: true });
  fs.mkdirSync(libDir, { recursive: true });

  // two real fxp files on "disk" (patch C exists only in the pack index — simulates
  // a pack entry whose patch is not installed on this machine). Patch D is a
  // GENERATED patch: its fxp is CARRIED inside the pack's generated/ dir.
  const chunks = {
    A: Buffer.concat([Buffer.from('sub3'), Buffer.from([1, 2, 3, 4, 5])]),
    B: Buffer.concat([Buffer.from('sub3'), Buffer.from([9, 8, 7])]),
    D: Buffer.concat([Buffer.from('sub3'), Buffer.from([4, 4, 4, 4])]),
  };
  const shas: Record<string, string> = {};
  for (const [key, chunk] of Object.entries(chunks)) {
    const fxp = buildFxp(chunk, `Patch ${key}`);
    const dest = key === 'D'
      ? path.join(packDir, 'generated', 'generated__x__D.fxp')
      : path.join(libDir, `${key}.fxp`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, fxp);
    shas[key] = crypto.createHash('sha256').update(fxp).digest('hex');
  }
  shas.C = 'f'.repeat(64); // not present locally

  // pooled vectors: query [1,0,0,0] ranks A > B > C; D sits low but present
  const pooled = [
    norm([1, 0, 0, 0]), // A
    norm([0.8, 0.6, 0, 0]), // B
    norm([0, 1, 0, 0]), // C
    norm([0.3, 0, 0.95, 0]), // D (generated, carried in pack)
  ];
  // per-probe observation vectors; B's riff probe beats A's riff probe so
  // probe weighting can flip the rerank
  const obs = [
    norm([0.9, 0.1, 0, 0]), // 0: A / riff
    norm([1, 0, 0, 0]), // 1: A / pad
    norm([1, 0, 0, 0]), // 2: B / riff
    norm([0, 0, 1, 0]), // 3: B / pad
    norm([0, 1, 0, 0]), // 4: C / riff
    norm([0, 1, 0, 0]), // 5: C / pad
    norm([0.3, 0, 0.95, 0]), // 6: D / riff
    norm([0.3, 0, 0.95, 0]), // 7: D / pad
  ];

  const rows = [
    { idx: 0, sha256: shas.A, id: 'factory/Basses/A.fxp', name: 'Patch A', category: 'Basses', source: 'factory', author: 't', obs: { 'riff-v1': 0, 'pad-v1': 1 } },
    { idx: 1, sha256: shas.B, id: 'factory/Basses/B.fxp', name: 'Patch B', category: 'Basses', source: 'factory', author: 't', obs: { 'riff-v1': 2, 'pad-v1': 3 } },
    { idx: 2, sha256: shas.C, id: 'factory/Basses/C.fxp', name: 'Patch C', category: 'Basses', source: 'factory', author: 't', obs: { 'riff-v1': 4, 'pad-v1': 5 } },
    { idx: 3, sha256: shas.D, id: 'generated/x/D', name: 'Patch D', category: 'Gen-bass', source: 'generated', author: 'factory', obs: { 'riff-v1': 6, 'pad-v1': 7 } },
  ];

  fs.writeFileSync(
    path.join(packDir, 'manifest.json'),
    JSON.stringify({
      schema: 'sas.patch-index-pack/v1',
      model: 'test-model',
      dims: DIMS,
      patchCount: rows.length,
      obsCount: obs.length,
      probes: ['riff-v1', 'pad-v1'],
    }),
  );
  fs.writeFileSync(path.join(packDir, 'patches.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'));
  fs.writeFileSync(path.join(packDir, 'pooled.f32'), f32(pooled));
  fs.writeFileSync(path.join(packDir, 'obs.f32'), f32(obs));

  return { packDir, libDir: path.join(root, 'surge-lib'), chunks };
}

describe('PatchIndexService', () => {
  let root: string;
  let fixture: Fixture;
  let service: PatchIndexService;
  const query = new Float32Array(norm([1, 0, 0, 0]));

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-index-test-'));
    fixture = buildFixture(root);
    service = new PatchIndexService({
      packDir: fixture.packDir,
      surgeLibraryDirs: [fixture.libDir],
      cacheDir: root,
    });
    await service.initialize();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('loads the pack, intersects the local library, and resolves pack-carried generated patches', () => {
    expect(service.getStatus()).toEqual({
      packLoaded: true,
      packPatchCount: 4,
      availablePatchCount: 3, // A+B local, D carried in the pack; C not installed
      model: 'test-model',
    });
  });

  it('ranks available patches by cosine and never returns uninstalled ones', () => {
    const ranked = service.rank(query, { limit: 8 });
    expect(ranked.map((r) => r.row.name)).toEqual(['Patch A', 'Patch B', 'Patch D']);
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score);
  });

  it('resolves a generated pack-carried patch to an applyable state', async () => {
    const gen = service.rank(new Float32Array(norm([0, 0, 1, 0])), { limit: 1 })[0];
    expect(gen.row.source).toBe('generated');
    const state = await service.getPatchState(gen.row);
    expect(state).not.toBeNull();
    expect(decodePluginStateB64(state as string).equals(fixture.chunks.D)).toBe(true);
  });

  it('probe weighting changes the rerank (register awareness hook)', () => {
    // riff-only weighting: B's riff obs is a perfect query match, beating A's
    const riffOnly = service.rank(query, { limit: 2, probeWeights: { 'riff-v1': 1, 'pad-v1': 0 } });
    expect(riffOnly[0].bestProbe).toBe('riff-v1');
    const padOnly = service.rank(query, { limit: 2, probeWeights: { 'riff-v1': 0, 'pad-v1': 1 } });
    expect(padOnly[0].row.name).toBe('Patch A'); // A's pad obs is the perfect match
    expect(padOnly[0].bestProbe).toBe('pad-v1');
  });

  it('shuffle sampling excludes tried patches and stays within the pool', () => {
    const tried = new Set(['factory/Basses/A.fxp', 'generated/x/D']);
    for (let i = 0; i < 20; i++) {
      const pick = service.sampleForShuffle(query, { excludeIds: tried });
      expect(pick?.row.name).toBe('Patch B');
    }
    const all = new Set(['factory/Basses/A.fxp', 'factory/Basses/B.fxp', 'generated/x/D']);
    expect(service.sampleForShuffle(query, { excludeIds: all })).toBeNull();
  });

  it('shuffle sampling is deterministic under an injected rng', () => {
    const first = service.sampleForShuffle(query, { rng: () => 0 });
    expect(first?.row.name).toBe('Patch A'); // roll 0 lands on the top-ranked entry
  });

  it('resolves a ranked patch to an applyable <PLUGIN> state blob', async () => {
    const [top] = service.rank(query, { limit: 1 });
    const state = await service.getPatchState(top.row);
    expect(state).not.toBeNull();
    expect(decodePluginStateB64(state as string).equals(fixture.chunks.A)).toBe(true);
  });

  it('reuses the hash cache on a second initialization', async () => {
    const second = new PatchIndexService({
      packDir: fixture.packDir,
      surgeLibraryDirs: [fixture.libDir],
      cacheDir: root,
    });
    await second.initialize();
    expect(second.getStatus().availablePatchCount).toBe(3);
  });
});

const mockSampleRoot = jest.fn<string | null, [string]>();
jest.mock('../pack-download-service', () => ({ PackDownloadService: { getSampleRoot: (id: string) => mockSampleRoot(id) } }));

describe('the kept list of hashes', () => {
  let userData: string;
  let fixture: Fixture;
  const list = (): string => path.join(userData, 'patch-index-cache', 'fxp-hash-cache.json');
  const start = async (): Promise<PatchIndexService> => {
    resetPatchIndexServiceForTests();
    const service = getPatchIndexService();
    await service.initialize();
    return service;
  };

  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-index-kept-'));
    fixture = buildFixture(path.join(userData, 'sample-packs'));
    mockSampleRoot.mockReturnValue(fixture.packDir);
    process.env.SAS_SURGE_LIBRARY_DIRS = fixture.libDir;
  });
  afterEach(() => {
    delete process.env.SAS_SURGE_LIBRARY_DIRS;
    resetPatchIndexServiceForTests();
    fs.rmSync(userData, { recursive: true, force: true });
  });

  it('lies in the folder of the app, outside the pack, and is not written again when nothing changed', async () => {
    await start();
    expect(Object.keys(JSON.parse(fs.readFileSync(list(), 'utf8')))).toHaveLength(3);
    fs.utimesSync(list(), 1, 1);
    await start();
    expect(fs.statSync(list()).mtimeMs).toBe(1000);
  });

  it('has a new hash for a sound that changed, and none for one that is gone', async () => {
    const [a, b] = ['A', 'B'].map((n) => path.join(fixture.libDir, 'patches_factory', 'Basses', `${n}.fxp`));
    await start();
    const before = JSON.parse(fs.readFileSync(list(), 'utf8'));
    fs.writeFileSync(a, buildFxp(Buffer.from('sub3 another sound'), 'Patch A'));
    fs.rmSync(b);
    expect((await start()).getStatus().availablePatchCount).toBe(1); // the one that the pack carries
    const after = JSON.parse(fs.readFileSync(list(), 'utf8'));
    expect(after[a].sha256).toBe(crypto.createHash('sha256').update(fs.readFileSync(a)).digest('hex'));
    expect(after[a].sha256).not.toBe(before[a].sha256);
    expect(after[b]).toBeUndefined();
  });

  it.each(['null', '3', '{"cut'])('is made again when it is damaged: %s', async (text) => {
    await start();
    fs.writeFileSync(list(), text);
    expect((await start()).getStatus().availablePatchCount).toBe(3);
    expect(Object.keys(JSON.parse(fs.readFileSync(list(), 'utf8')))).toHaveLength(3);
  });
});
