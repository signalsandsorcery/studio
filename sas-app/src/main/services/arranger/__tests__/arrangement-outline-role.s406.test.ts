/**
 * @jest-environment node
 *
 * S-406 (host brief §2.4, mgmt ruling b): getArrangementOutline's `role` comes from the bound arrangement's song
 * lyric document — set only when the section has a non-empty role there, never guessed from a label or a name.
 * No document → no role anywhere (the S-395 outline test keeps asserting that); a document without a section's
 * role → that section has none.
 */
import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';
import { orderedInstances } from '@signalsandsorcery/arranger-contract';
import { loadArrangementOutline } from '../arrangement-outline';
import { SONG_LYRICS_KEY, SONG_LYRICS_PLUGIN_ID, SONG_LYRICS_SCOPE } from '../song-lyrics-store';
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

beforeEach(async () => {
  p = await seedArrangerProject('outline-role');
  ws = new ArrangementWorkspace({ db: p.db });
  arrangementId = ws.getOrCreateProjectArrangement(p.projectId); // Verse, Hook
});
afterEach(() => {
  p.destroy();
});

/** Store a lyric document whose sections are `fields` (S-591C: the music-DB writers are gone). */
function storeSections(fields: Record<string, Partial<SongLyrics['sections'][string]>>, sceneOf: (id: string) => string): void {
  const sections: SongLyrics['sections'] = {};
  for (const [id, f] of Object.entries(fields)) sections[id] = { sceneId: sceneOf(id), voiceTrackDbId: null, lines: [], locks: [], hints: [], ...f };
  storeLyricsRow(p.db, p.projectId, arrangementId, { version: 1, arrangementId, description: '', sections, spare: [], updatedAt: 1 });
}

const ids = (): string[] => {
  const d = ws.load(p.projectId, arrangementId);
  return d ? orderedInstances(d).map((i) => String(i.id)) : [];
};

describe('getArrangementOutline role from the song lyric document (S-406)', () => {
  it('no document: no section has a role (labels and names are never read for it)', () => {
    const outline = loadArrangementOutline(p.db, p.projectId);
    expect(outline?.sections).toHaveLength(2);
    for (const s of outline?.sections ?? []) expect('role' in s).toBe(false);
  });

  it('a document role is the section\'s role; a section without one in the document has none', () => {
    const [verse, hook] = ids();
    storeSections({ [verse]: { role: 'Chorus' }, [hook]: { lines: ['words, no role'] } }, (id) => (id === verse ? p.sceneA : p.sceneB));
    const [v, h] = loadArrangementOutline(p.db, p.projectId)?.sections ?? [];
    expect(v).toMatchObject({ instanceId: verse, role: 'chorus' });
    expect(h.instanceId).toBe(hook);
    expect('role' in h).toBe(false);
  });

  it('a blank role in a stored document is no role', () => {
    const [verse] = ids();
    storeSections({ [verse]: { lines: ['x'], role: '   ' } }, () => p.sceneA);
    expect('role' in (loadArrangementOutline(p.db, p.projectId)?.sections[0] ?? {})).toBe(false);
  });
});
