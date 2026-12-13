/**
 * @jest-environment node
 *
 * S-406 (D-206): the song lyric document's storage and lifecycle, on a real migrated DB (seedArrangerProject: Verse
 * 4 bars, Hook 2 bars) and the real arrangement workspace.
 * - the store reader: one plugin_data row ('sas:lyrics', scope 'arrangement', key 'song'), project-scoped;
 * - the lifecycle (pure): added → empty section; removed → spare (words never lost); reorder → nothing;
 * - the .sas remap: arrangementId, sceneId and voiceTrackDbId (sections and spare) through the import's maps,
 *   instance ids kept;
 * - the chorus rule (pure) and the take-pin plan (groupId from voiceTrackDbId's alt group, order = the take's unit).
 *
 * S-591C: the cases over the music-DB writers (writeSectionLyrics, followArrangementChange) went with them.
 */
import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { orderedInstances, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { songLinesSignature } from '@signalsandsorcery/plugin-sdk/song-lyrics';
import { remapArrangementScopedEntry } from '../arrangement-remap';
import {
  parseSongLyrics,
  placementsOf,
  readSongLyrics,
  reconcileSongLyrics,
  SONG_LYRICS_KEY,
  SONG_LYRICS_PLUGIN_ID,
  SONG_LYRICS_SCOPE,
} from '../song-lyrics-store';
import { planSongLyricsTakePins, sectionStatus } from '../song-lyrics-service';
import { buildSceneCatalog } from '../arrangement-catalog';
import { chorusRepeatPatches, repeatTargetFor } from '../../../../shared/song-lyrics/chorus-rule';
import type { SongLyrics } from '../../../../shared/types/song-lyrics.types';
import { ArrangementWorkspace } from '../arrangement-workspace';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

jest.setTimeout(60_000);

/** Store a lyric document row as the removed music-DB writer did (S-591C: tests seed the row directly). */
function storeLyricsRow(db: Database.Database, projectId: string, arrangementId: string, doc: SongLyrics): void {
  db.prepare(
    `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(plugin_id, project_id, scope, scope_id, key) DO UPDATE SET value = excluded.value`
  ).run(randomUUID(), SONG_LYRICS_PLUGIN_ID, projectId, SONG_LYRICS_SCOPE, arrangementId, SONG_LYRICS_KEY, JSON.stringify({ ...doc, arrangementId }));
}

let p: SeededArrangerProject;
let ws: ArrangementWorkspace;
let arrangementId: string;

function doc(): ArrangementDoc {
  const d = ws.load(p.projectId, arrangementId);
  if (!d) throw new Error('no arrangement');
  return d;
}

function ids(): string[] {
  return orderedInstances(doc()).map((i) => String(i.id));
}

beforeEach(async () => {
  p = await seedArrangerProject('lyrics-store');
  ws = new ArrangementWorkspace({ db: p.db });
  arrangementId = ws.getOrCreateProjectArrangement(p.projectId); // Verse, Hook
});
afterEach(() => {
  p.destroy();
});

const base = (sections: SongLyrics['sections'], spare: SongLyrics['spare'] = []): SongLyrics => ({
  version: 1,
  arrangementId: 'a1',
  description: '',
  sections,
  spare,
  updatedAt: 1,
});
const sec = (sceneId: string, lines: string[] = [], extra: Partial<SongLyrics['sections'][string]> = {}): SongLyrics['sections'][string] => ({
  sceneId,
  voiceTrackDbId: null,
  lines,
  locks: [],
  hints: [],
  ...extra,
});

describe('the store reader (one plugin_data row, project-scoped)', () => {
  it('reads the SDK document under sas:lyrics / arrangement / song; another project never sees it', () => {
    expect(readSongLyrics(p.db, p.projectId, arrangementId)).toBeNull();
    const d = base({ x: sec(p.sceneA, ['one', 'two'], { role: 'verse', take: 0, renderedSig: 'sl1:x:2' }) });
    storeLyricsRow(p.db, p.projectId, arrangementId, d);
    expect(readSongLyrics(p.db, p.projectId, arrangementId)).toEqual({ ...d, arrangementId });
    const row = p.db.prepare(`SELECT plugin_id, scope, scope_id, key FROM plugin_data WHERE project_id = ? AND plugin_id = ?`).get(p.projectId, SONG_LYRICS_PLUGIN_ID);
    expect(row).toEqual({ plugin_id: 'sas:lyrics', scope: 'arrangement', scope_id: arrangementId, key: SONG_LYRICS_KEY });
    expect(readSongLyrics(p.db, p.otherProjectId, arrangementId)).toBeNull();
  });

  it('parse drops what is not a document (malformed sections or spare are skipped)', () => {
    expect(parseSongLyrics('nope')).toBeNull();
    expect(parseSongLyrics(JSON.stringify({ version: 2, arrangementId: 'a' }))).toBeNull();
    const parsed = parseSongLyrics(JSON.stringify({ version: 1, arrangementId: 'a', description: 'd', sections: { ok: sec('s', ['l']), bad: { sceneId: 3 } }, spare: [{ nope: 1 }], updatedAt: 5 }));
    expect(parsed?.sections).toEqual({ ok: sec('s', ['l']) });
    expect(parsed?.spare).toEqual([]);
  });
});

describe('the lifecycle (pure)', () => {
  const placements = [
    { instanceId: 'v1', sceneId: 'V' },
    { instanceId: 'h1', sceneId: 'H' },
  ];

  it('a removed placement moves its words to spare; a section repeating it keeps the words as its own', () => {
    const d = base({ v1: sec('V', ['a', 'b'], { voiceTrackDbId: 't1' }), h1: sec('H'), v2: sec('V', ['a', 'b'], { sameAs: 'v1' }), gone: sec('H') });
    const next = reconcileSongLyrics(d, [{ instanceId: 'h1', sceneId: 'H' }, { instanceId: 'v2', sceneId: 'V' }], 9);
    expect(next?.doc.sections).toEqual({ h1: sec('H'), v2: sec('V', ['a', 'b']) });
    expect(next?.doc.spare).toEqual([{ sceneId: 'V', voiceTrackDbId: 't1', lines: ['a', 'b'], from: 'v1' }]); // the empty one left nothing
    expect(next?.instanceIds.sort()).toEqual(['gone', 'v1', 'v2']);
  });

  it('a new placement gets an empty section with its scene\'s reading; one that left words in spare gets them back', () => {
    const d = base({ v1: sec('V', ['a'], { voiceTrackDbId: 't1' }) }, [{ sceneId: 'H', voiceTrackDbId: 't9', lines: ['back'], from: 'h1' }]);
    const next = reconcileSongLyrics(d, [...placements, { instanceId: 'v2', sceneId: 'V' }], 9);
    expect(next?.doc.sections.h1).toMatchObject({ sceneId: 'H', voiceTrackDbId: 't9', lines: ['back'] });
    expect(next?.doc.sections.v2).toEqual(sec('V', [], { voiceTrackDbId: 't1' }));
    expect(next?.doc.spare).toEqual([]);
  });

  it('the same placements in another order change nothing', () => {
    const d = base({ v1: sec('V'), h1: sec('H') });
    expect(reconcileSongLyrics(d, [...placements].reverse(), 9)).toBeNull();
  });
});

describe('the .sas remap', () => {
  it('arrangementId → the new one; sceneId and voiceTrackDbId through the maps (sections and spare); instance ids stay', () => {
    const d = base({ i1: sec('sA', ['x'], { voiceTrackDbId: 'tOld', sameAs: undefined }), i2: sec('sB', ['y']) }, [{ sceneId: 'sA', voiceTrackDbId: 'tOld', lines: ['z'], from: 'i9' }]);
    const out = remapArrangementScopedEntry(
      { pluginId: SONG_LYRICS_PLUGIN_ID, scopeId: 'arrOld', key: SONG_LYRICS_KEY, value: JSON.stringify(d) },
      new Map([['arrOld', 'arrNew']]),
      new Map([['tOld', 'tNew']]),
      new Map([['sA', 'sA2']])
    );
    expect(out.scopeId).toBe('arrNew');
    const parsed = parseSongLyrics(out.value);
    expect(parsed?.arrangementId).toBe('arrNew');
    expect(Object.keys(parsed?.sections ?? {}).sort()).toEqual(['i1', 'i2']);
    expect(parsed?.sections.i1).toMatchObject({ sceneId: 'sA2', voiceTrackDbId: 'tNew', lines: ['x'] });
    expect(parsed?.sections.i2).toMatchObject({ sceneId: 'sB', voiceTrackDbId: null });
    expect(parsed?.spare).toEqual([{ sceneId: 'sA2', voiceTrackDbId: 'tNew', lines: ['z'], from: 'i9' }]);
  });

  it('a row of an arrangement the archive does not carry, and other keys, are left as they were', () => {
    const v = JSON.stringify(base({}));
    expect(remapArrangementScopedEntry({ pluginId: SONG_LYRICS_PLUGIN_ID, scopeId: 'x', key: SONG_LYRICS_KEY, value: v }, new Map(), new Map(), new Map())).toEqual({ scopeId: 'x', value: v });
    expect(remapArrangementScopedEntry({ pluginId: 'other', scopeId: 'a', key: 'k', value: 'raw' }, new Map([['a', 'b']]), new Map())).toEqual({ scopeId: 'b', value: 'raw' });
  });
});

describe('the chorus rule (pure, D-206 #4)', () => {
  const placements = [
    { instanceId: 'c1', sceneId: 'C' },
    { instanceId: 'v1', sceneId: 'V' },
    { instanceId: 'c2', sceneId: 'C' },
    { instanceId: 'c3', sceneId: 'C' },
  ];

  it('later empty placements of a scene with the same role repeat the first; own words or another role stay', () => {
    const d = base({
      c1: sec('C', ['la la'], { role: 'chorus' }),
      v1: sec('V', [], { role: 'chorus' }), // another scene: never linked
      c2: sec('C', [], { role: 'chorus' }),
      c3: sec('C', ['my own words'], { role: 'chorus' }),
    });
    expect(chorusRepeatPatches(placements, d)).toEqual([{ instanceId: 'c2', sameAs: 'c1' }]);
    expect(chorusRepeatPatches(placements, { ...d, sections: { ...d.sections, c2: sec('C', [], { role: 'bridge' }) } })).toEqual([]);
    expect(chorusRepeatPatches(placements, d, ['v1'])).toEqual([]); // scoped to v1's group: nothing to link
  });

  it('the "Repeat <section>" target is the first earlier placement of the scene with the same role', () => {
    const d = base({ c1: sec('C', ['x'], { role: 'chorus' }), c2: sec('C', [], { role: 'chorus' }), c3: sec('C', [], { sameAs: 'c1' }) });
    expect(repeatTargetFor(placements, d, 'c2')).toBe('c1');
    expect(repeatTargetFor(placements, d, 'c1')).toBeNull();
    expect(repeatTargetFor(placements, d, 'c3')).toBeNull(); // already repeats it
  });
});

describe('status and take pins', () => {
  it('status: empty / written / rendered / take stale (the SDK signature)', () => {
    const lines = ['one', 'two'];
    const d = base({ e: sec('S'), w: sec('S', lines), r: sec('S', lines, { renderedSig: songLinesSignature(lines) }), s: sec('S', ['changed'], { renderedSig: songLinesSignature(lines) }) });
    expect(['e', 'w', 'r', 's'].map((id) => sectionStatus(d, id))).toEqual(['empty', 'written', 'rendered', 'take-stale']);
  });

  it('one op per section whose take is set: groupId from voiceTrackDbId\'s alt group, order = that take\'s unit', () => {
    p.db.prepare('UPDATE tracks SET alt_group_id = ?, alt_group_order = ? WHERE id = ? AND project_id = ?').run('grp-v', 0, p.tracks.a1, p.projectId);
    p.db.prepare('UPDATE tracks SET alt_group_id = ?, alt_group_order = ? WHERE id = ? AND project_id = ?').run('grp-v', 1, p.tracks.a2, p.projectId);
    const [verse, hook] = ids();
    const words = base({
      [verse]: sec(p.sceneA, ['x'], { voiceTrackDbId: p.tracks.a1, take: 1 }),
      [hook]: sec(p.sceneB, ['y'], { voiceTrackDbId: p.tracks.b1, take: 0 }), // b1 is in no takes group
    });
    const plan = planSongLyricsTakePins(words, doc(), buildSceneCatalog(p.db, p.projectId));
    expect(plan.ops).toEqual([{ op: 'set_instance_alt_pick', instanceId: verse, groupId: 'grp-v', order: 1 }]);
    expect(plan.pins).toEqual([{ instanceId: verse, groupId: 'grp-v', take: 1, order: 1, unchanged: false }]);
    expect(plan.skipped).toEqual([{ instanceId: hook, reason: 'not-a-takes-group' }]);
    expect(placementsOf(doc()).map((x) => x.instanceId)).toEqual([verse, hook]);
  });
});
