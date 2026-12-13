/**
 * @jest-environment node
 *
 * S-591 (D-882): the album-shape fixture generator. The table holds Mac A's anonymised counts; each spec must yield
 * exactly those counts; the default subset must cover every edge case; the legacy project must hold what the converter
 * reads (DB rows, the stamped Edit, the stems, the slots); the synthetic scan record must carry the ids the core's
 * index derives (a wrong id means every slot is dropped as "not in the scan record").
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildLegacyUserData, shapeEditXml, shapeUid, syntheticScanRecords, syntheticVst3, vst3DeprecatedUid, vst3UniqueId } from '../album-shapes/build';
import { ALBUM_SHAPES_VERSION, DEFAULT_SUBSET, HOSTED_SLOT_SHAPES, SHAPE_TABLE, selectShapes, shapeName, shapeSpec } from '../album-shapes/shapes';

describe('album shapes: the table and the specs', () => {
  test('24 rows as given (scenes / tracks / MIDI / audio / arrangements / external FX), one MIDI clip per track', () => {
    expect(SHAPE_TABLE).toHaveLength(24);
    const row = (n: number): number[] => {
      const r = SHAPE_TABLE[n - 1];
      return [r.scenes, r.tracks, r.midiClips, r.audioClips, r.arrangements, r.externalFx];
    };
    expect(row(1)).toEqual([3, 46, 46, 46, 1, 0]);
    expect(row(4)).toEqual([3, 43, 43, 43, 1, 4]);
    expect(row(8)).toEqual([4, 42, 42, 42, 1, 0]);
    expect(row(11)).toEqual([3, 34, 34, 6, 1, 0]);
    expect(row(21)).toEqual([3, 62, 62, 56, 1, 0]);
    expect(row(24)).toEqual([3, 55, 55, 47, 1, 0]);
    expect(SHAPE_TABLE.every((r) => r.midiClips === r.tracks)).toBe(true);
    expect(ALBUM_SHAPES_VERSION).toBeGreaterThanOrEqual(1);
  });

  test('every spec yields its row exactly: frozen tracks = audio clips, slots, arrangement instances', () => {
    for (const r of SHAPE_TABLE) {
      const s = shapeSpec(r);
      expect(s.tracks).toHaveLength(r.tracks);
      expect(s.scenes).toHaveLength(r.scenes);
      expect(s.tracks.filter((t) => t.frozen)).toHaveLength(r.audioClips);
      expect(s.tracks.reduce((n, t) => n + t.externalFx, 0)).toBe(r.externalFx);
      expect(s.expected).toMatchObject({ scenes: r.scenes, tracks: r.tracks, midiClips: r.midiClips, audioClips: r.audioClips, arrangements: r.arrangements, externalFx: r.externalFx });
      expect(s.expected.instances).toBe(r.arrangements > 0 ? r.scenes : 0);
      expect(s.expected.hostedSlots).toBe(HOSTED_SLOT_SHAPES.has(r.n) ? 2 : 0);
      // Every scene holds tracks (the round-robin), and frozen tracks are spread, not one block.
      for (let i = 0; i < r.scenes; i++) expect(s.tracks.some((t) => t.scene === i)).toBe(true);
    }
  });

  test('names are neutral, and about a third of the shapes carry engine_folder_id', () => {
    const specs = SHAPE_TABLE.map(shapeSpec);
    for (const s of specs) {
      expect(s.name).toMatch(/^shape-\d\d$/);
      expect(s.scenes.every((n) => /^scene-\d+$/.test(n))).toBe(true);
      expect(s.tracks.every((t) => /^track-\d+$/.test(t.name))).toBe(true);
    }
    const withIds = specs.filter((s) => s.engineFolderIds).length;
    expect(withIds).toBeGreaterThanOrEqual(6);
    expect(withIds).toBeLessThanOrEqual(10);
  });

  test('the default subset covers every edge case of the table', () => {
    const sub = selectShapes('default');
    expect(sub.length).toBeGreaterThanOrEqual(8);
    const has = (pred: (r: (typeof SHAPE_TABLE)[number]) => boolean): boolean => sub.some(pred);
    expect(has((r) => r.scenes === 4)).toBe(true);
    expect(has((r) => r.audioClips === 0)).toBe(true);
    expect(has((r) => r.externalFx > 0)).toBe(true);
    expect(has((r) => r.audioClips * 2 < r.tracks)).toBe(true);
    for (const n of SHAPE_TABLE.filter((r) => r.arrangements === 0).map((r) => r.n)) expect(DEFAULT_SUBSET).toContain(n);
    const maxTracks = Math.max(...SHAPE_TABLE.map((r) => r.tracks));
    const minTracks = Math.min(...SHAPE_TABLE.map((r) => r.tracks));
    expect(has((r) => r.tracks === maxTracks)).toBe(true);
    expect(has((r) => r.tracks === minTracks)).toBe(true);
    expect(has((r) => HOSTED_SLOT_SHAPES.has(r.n))).toBe(true);
    expect(has((r) => shapeSpec(r).engineFolderIds)).toBe(true);
  });

  test('selectShapes: all, a list, and a refused number', () => {
    expect(selectShapes('all')).toHaveLength(24);
    expect(selectShapes('3,7').map((r) => shapeName(r.n))).toEqual(['shape-03', 'shape-07']);
    expect(() => selectShapes('25')).toThrow(/no shape 25/);
  });
});

describe('album shapes: the legacy project and the scan record', () => {
  let root = '';
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 's591-shapes-'));
  });
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('the VST3 ids derive from the class id as the core checks them (a real scan record pair)', () => {
    // A lab scan record's entry (a lab test plugin): classId 5341534c4c4142010000005000000000.
    expect(vst3UniqueId('5341534c4c4142010000005000000000') | 0).toBe(-1074452315);
    expect(vst3DeprecatedUid('5341534c4c4142010000005000000000') | 0).toBe(-1489460437);
    const v = syntheticVst3(7);
    expect(v.uniqueId).toBe(vst3UniqueId(v.classId) | 0);
    expect(parseInt(v.uniqueIdHex, 16) | 0).toBe(v.uniqueId);
  });

  test('the legacy userData holds each shape as the converter reads it', async () => {
    const specs = [shapeSpec(SHAPE_TABLE[3]), shapeSpec(SHAPE_TABLE[10])]; // shape-04 (external FX), shape-11 (hosted, folder ids)
    const legacy = await buildLegacyUserData(path.join(root, 'legacy'), specs);
    try {
      for (const p of legacy.projects) {
        const e = p.spec.expected;
        const count = (sql: string): number => (legacy.db.prepare(sql).get(p.projectId) as { n: number }).n;
        expect(count('SELECT COUNT(*) AS n FROM loop_sections WHERE project_id = ?')).toBe(e.scenes);
        expect(count('SELECT COUNT(*) AS n FROM tracks WHERE project_id = ?')).toBe(e.tracks);
        expect(count("SELECT COUNT(*) AS n FROM tracks WHERE project_id = ? AND midi_data IS NOT NULL AND plugin_id LIKE '@signalsandsorcery/%'")).toBe(e.tracks);
        expect(count('SELECT COUNT(*) AS n FROM track_freezes WHERE project_id = ? AND is_active = 1')).toBe(e.audioClips);
        expect(count("SELECT COUNT(*) AS n FROM plugin_data WHERE project_id = ? AND plugin_id = 'sas.track-fx'")).toBe(e.externalFxTracks);
        expect(count('SELECT COUNT(*) AS n FROM arrangement_instances WHERE project_id = ?')).toBe(e.instances);
        expect(count('SELECT COUNT(*) AS n FROM loop_sections WHERE project_id = ? AND engine_folder_id IS NOT NULL')).toBe(p.spec.engineFolderIds ? e.scenes : 0);
        const stems = legacy.db.prepare('SELECT wav_path FROM track_freezes WHERE project_id = ?').all(p.projectId) as Array<{ wav_path: string }>;
        for (const s of stems) {
          const h = fs.readFileSync(s.wav_path).subarray(0, 44);
          expect(h.toString('ascii', 0, 4)).toBe('RIFF');
          expect(h.readUInt16LE(34)).toBe(24);
        }
        const xml = fs.readFileSync(p.sasproj, 'utf8');
        expect(xml.match(/<TRACK /g)).toHaveLength(e.tracks);
        expect(xml.match(/sasTrackId="/g)).toHaveLength(e.tracks);
        expect((xml.match(/\.vst3"/g) ?? []).length + (xml.match(/AudioUnit:/g) ?? []).length).toBe(e.externalFx + e.hostedSlots);
      }
    } finally {
      legacy.db.close();
    }
  });

  test('the Edit and the scan record name the same slots, and the record is sorted and well-formed', () => {
    const specs = SHAPE_TABLE.map(shapeSpec);
    const rec = syntheticScanRecords(specs);
    const vst3 = JSON.parse(rec.vst3) as { entries: Array<{ path: string; result: { descriptions: Array<{ classId: string; uniqueId: number; deprecatedUid: number }> } }>; schema: string };
    const au = JSON.parse(rec.au) as { entries: Array<{ result: { descriptions: Array<{ auCodes: string }> } }>; schema: string };
    expect(vst3.schema).toBe('sas-plugin-scan/1');
    expect(au.schema).toBe('sas-plugin-scan-au/1');
    const paths = vst3.entries.map((e) => e.path);
    expect(paths).toEqual([...paths].sort());
    for (const e of vst3.entries) {
      const d = e.result.descriptions[0];
      expect(d.uniqueId).toBe(vst3UniqueId(d.classId) | 0);
      expect(d.deprecatedUid).toBe(vst3DeprecatedUid(d.classId) | 0);
    }
    expect(au.entries[0].result.descriptions[0].auCodes).toBe('61756678-64656c79-6170706c');
    // Every VST3 the shapes' Edits name has its entry (slots of one key in several shapes share it), and no more.
    const named = new Set<string>();
    for (const s of specs) {
      const xml = shapeEditXml(s, s.tracks.map((t) => shapeUid(`x/${t.index}`)));
      for (const m of xml.matchAll(/filename="([^"]+\.vst3)"/g)) named.add(m[1]);
    }
    expect(named.size).toBeGreaterThan(0);
    expect(new Set(paths)).toEqual(named);
  });
});
