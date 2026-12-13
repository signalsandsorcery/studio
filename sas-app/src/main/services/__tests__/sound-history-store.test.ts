/**
 * Tests for the main-process sound-history store.
 *
 * Uses a REAL in-memory SQLite DB + PluginDataService (per CLAUDE.md: never mock
 * the DB layer) so the read→write→read round-trip and the dedup / favorite-aware
 * eviction logic are exercised against the actual `plugin_data` table — the same
 * table the renderer `useSoundHistory` hook persists to.
 */

import Database from 'better-sqlite3';

let testDb: Database.Database;

import { createTestDatabase, seedProject, type ProjectSeed } from '../../../test/helpers/create-test-database';
import { PluginDataService } from '../plugin-data-service';
import { readHistory, appendEntry, setCursor, setFavorite } from '../sound-history-store';

// Plugin data lived in the retired music DB (D-672): the host logic under test binds an in-memory stand-in.
jest.mock('../plugin-data-service', () => require('../../../test/helpers/in-memory-plugin-data-service'));

const PLUGIN = '@signalsandsorcery/synth-generator';
const SCENE = 'scene-uuid';
const DBID = 'track-uuid';

describe('sound-history-store', () => {
  let project: ProjectSeed;
  let pds: PluginDataService;

  beforeEach(async () => {
    testDb = await createTestDatabase();
    project = seedProject(testDb);
    pds = new PluginDataService(PLUGIN, project.id);
  });

  afterEach(() => {
    testDb.close();
  });

  it('returns an empty history for an unseeded track', () => {
    expect(readHistory(pds, SCENE, DBID)).toEqual({ entries: [], cursor: -1 });
  });

  it('persists an appended entry and moves the cursor (round-trips through the DB)', () => {
    appendEntry(pds, SCENE, DBID, { state: 'A' }, 'Acid', 12);
    const h = readHistory(pds, SCENE, DBID);
    expect(h.entries).toHaveLength(1);
    expect(h.entries[0]).toMatchObject({ descriptor: { state: 'A' }, label: 'Acid' });
    expect(h.cursor).toBe(0);
  });

  it('dedups: re-appending the current cursor descriptor is a no-op', () => {
    appendEntry(pds, SCENE, DBID, { state: 'A' }, 'Acid', 12);
    appendEntry(pds, SCENE, DBID, { state: 'A' }, 'Acid (again)', 12);
    expect(readHistory(pds, SCENE, DBID).entries).toHaveLength(1);
  });

  it('appends a genuinely different descriptor', () => {
    appendEntry(pds, SCENE, DBID, { state: 'A' }, 'Acid', 12);
    appendEntry(pds, SCENE, DBID, { state: 'B' }, 'Warm', 12);
    const h = readHistory(pds, SCENE, DBID);
    expect(h.entries.map((e) => e.label)).toEqual(['Acid', 'Warm']);
    expect(h.cursor).toBe(1);
  });

  it('evicts the oldest entry when over the cap', () => {
    appendEntry(pds, SCENE, DBID, { state: 'A' }, 'A', 2);
    appendEntry(pds, SCENE, DBID, { state: 'B' }, 'B', 2);
    appendEntry(pds, SCENE, DBID, { state: 'C' }, 'C', 2);
    const h = readHistory(pds, SCENE, DBID);
    expect(h.entries.map((e) => e.label)).toEqual(['B', 'C']);
    expect(h.cursor).toBe(1);
  });

  it('never evicts a favorited entry (favorites are cap-exempt)', () => {
    appendEntry(pds, SCENE, DBID, { state: 'A' }, 'A', 2);
    setFavorite(pds, SCENE, DBID, 0, true); // ⭐ A
    appendEntry(pds, SCENE, DBID, { state: 'B' }, 'B', 2);
    appendEntry(pds, SCENE, DBID, { state: 'C' }, 'C', 2); // over cap → evict oldest NON-favorite (B)
    const h = readHistory(pds, SCENE, DBID);
    expect(h.entries.map((e) => e.label)).toEqual(['A', 'C']);
    expect(h.entries[0].favorite).toBe(true);
  });

  it('setCursor moves to an existing entry and ignores out-of-range', () => {
    appendEntry(pds, SCENE, DBID, { state: 'A' }, 'A', 12);
    appendEntry(pds, SCENE, DBID, { state: 'B' }, 'B', 12);
    expect(setCursor(pds, SCENE, DBID, 0).cursor).toBe(0);
    expect(readHistory(pds, SCENE, DBID).cursor).toBe(0);
    // out of range — unchanged
    expect(setCursor(pds, SCENE, DBID, 9).cursor).toBe(0);
  });

  it('setFavorite toggles and accepts an explicit value', () => {
    appendEntry(pds, SCENE, DBID, { state: 'A' }, 'A', 12);
    expect(setFavorite(pds, SCENE, DBID, 0).entries[0].favorite).toBe(true); // toggle on
    expect(setFavorite(pds, SCENE, DBID, 0).entries[0].favorite).toBe(false); // toggle off
    expect(setFavorite(pds, SCENE, DBID, 0, true).entries[0].favorite).toBe(true); // explicit
  });

  it('clamps a persisted cursor that is out of range on read', () => {
    pds.set('scene', SCENE, `track:${DBID}:soundHistory`, { entries: [{ descriptor: { state: 'A' }, label: 'A' }], cursor: 9 });
    expect(readHistory(pds, SCENE, DBID).cursor).toBe(0);
  });
});
