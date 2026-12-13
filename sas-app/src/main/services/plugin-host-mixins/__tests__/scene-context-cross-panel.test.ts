/**
 * Coverage for the cross-panel "re-sound a part" discovery helpers added to
 * scene-context: the harmonic/neutral classifier (`panelFamily`), the one
 * compatibility gate (`sameScenePortBlocked` — only melodic→Drum is blocked),
 * and the same-scene candidate query (`loadSameSceneCrossPanelRows`). These are
 * pure / SQL helpers, so they run against a real in-memory SQLite (full
 * migrations) with seed data — no engine, no host. Only `engine-client` is
 * stubbed because scene-context imports `onSharedEngineEvent` at module load.
 */

jest.mock('../../../../audio-engine/engine-client', () => ({
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import {
  panelFamily,
  sameScenePortBlocked,
  loadSameSceneCrossPanelRows,
} from '../scene-context';
import {
  createTestDatabase,
  seedProject,
  seedScene,
  seedTrack,
  type ProjectSeed,
  type SceneSeed,
} from '../../../../test/helpers/create-test-database';

const DRUM = '@signalsandsorcery/drum-generator';
const SYNTH = '@signalsandsorcery/synth-generator';
const INSTRUMENT = '@signalsandsorcery/instrument-generator';

describe('panelFamily', () => {
  it('maps a panel by its plugin id (authoritative)', () => {
    expect(panelFamily(DRUM, null, null)).toBe('neutral');
    expect(panelFamily(SYNTH, null, null)).toBe('harmonic');
    expect(panelFamily(INSTRUMENT, null, null)).toBe('harmonic');
  });

  it('falls back to persisted layer_family for an unowned row', () => {
    expect(panelFamily(null, null, 'neutral')).toBe('neutral');
    expect(panelFamily(null, null, 'harmonic')).toBe('harmonic');
  });

  it('falls back to role inference when neither plugin nor layer_family is set', () => {
    expect(panelFamily(null, 'bass', null)).toBe('harmonic');
    expect(panelFamily(null, 'kicks', null)).toBe('neutral');
  });
});

describe('sameScenePortBlocked', () => {
  it('blocks a melodic source from being re-sounded by the Drum panel', () => {
    expect(sameScenePortBlocked(DRUM, SYNTH, 'bass', null)).toBe(true);
    expect(sameScenePortBlocked(DRUM, INSTRUMENT, 'keys', null)).toBe(true);
  });

  it('allows a percussive source into a melodic panel (tonal percussion)', () => {
    expect(sameScenePortBlocked(SYNTH, DRUM, 'kicks', null)).toBe(false);
    expect(sameScenePortBlocked(INSTRUMENT, DRUM, 'perc', null)).toBe(false);
  });

  it('allows the canonical instrument↔synth pairings', () => {
    expect(sameScenePortBlocked(SYNTH, INSTRUMENT, 'bass', null)).toBe(false);
    expect(sameScenePortBlocked(INSTRUMENT, SYNTH, 'lead', null)).toBe(false);
  });

  it('allows a percussive source into the Drum panel (defensive — same family)', () => {
    expect(sameScenePortBlocked(DRUM, null, 'snares', 'neutral')).toBe(false);
  });
});

describe('loadSameSceneCrossPanelRows', () => {
  let db: Database.Database;
  let project: ProjectSeed;
  let scene: SceneSeed;

  beforeEach(async () => {
    db = await createTestDatabase();
    project = seedProject(db, { tempo: 120 });
    scene = seedScene(db, project.id, { length_bars: 8 });
  });
  afterEach(() => { db.close(); });

  it('returns active-scene tracks owned by OTHER panels only', () => {
    // Own panel (synth) — excluded; the caller already shows it.
    seedTrack(db, { project_id: project.id, scene_id: scene.id, plugin_id: SYNTH, display_name: 'My Synth', role: 'lead' });
    // Other panels — the cross-panel candidates.
    const inst = seedTrack(db, { project_id: project.id, scene_id: scene.id, plugin_id: INSTRUMENT, display_name: 'Bass', role: 'bass' });
    const drum = seedTrack(db, { project_id: project.id, scene_id: scene.id, plugin_id: DRUM, display_name: 'Kit', role: 'kicks' });
    // Unclaimed (null plugin) — excluded (ownership ambiguous).
    seedTrack(db, { project_id: project.id, scene_id: scene.id, plugin_id: null, display_name: 'Legacy' });

    const rows = loadSameSceneCrossPanelRows(db, scene.id, project.id, SYNTH);
    expect(rows.map((r) => r.id).sort()).toEqual([inst.id, drum.id].sort());
    expect(rows.find((r) => r.id === inst.id)?.plugin_id).toBe(INSTRUMENT);
  });

  it('excludes deleted rows, other scenes, and other projects', () => {
    const keep = seedTrack(db, { project_id: project.id, scene_id: scene.id, plugin_id: INSTRUMENT, display_name: 'Keep', role: 'keys' });

    // Deleted in the active scene — excluded.
    const del = seedTrack(db, { project_id: project.id, scene_id: scene.id, plugin_id: INSTRUMENT, display_name: 'Deleted' });
    db.prepare("UPDATE tracks SET binding_status = 'deleted' WHERE id = ?").run(del.id);

    // Another scene in the same project — excluded.
    const other = seedScene(db, project.id, { length_bars: 8 });
    seedTrack(db, { project_id: project.id, scene_id: other.id, plugin_id: INSTRUMENT, display_name: 'Other Scene' });

    // Another project reusing the SAME db scene id — excluded by project_id.
    const proj2 = seedProject(db, { tempo: 120 });
    seedTrack(db, { project_id: proj2.id, scene_id: scene.id, plugin_id: INSTRUMENT, display_name: 'Other Project' });

    const rows = loadSameSceneCrossPanelRows(db, scene.id, project.id, SYNTH);
    expect(rows.map((r) => r.id)).toEqual([keep.id]);
  });

  it('from the Drum panel, offers the melodic tracks (caller gates them later)', () => {
    const synth = seedTrack(db, { project_id: project.id, scene_id: scene.id, plugin_id: SYNTH, display_name: 'Synth', role: 'bass' });
    // The Drum panel's own track is excluded (own panel).
    seedTrack(db, { project_id: project.id, scene_id: scene.id, plugin_id: DRUM, display_name: 'Own Kit' });

    const rows = loadSameSceneCrossPanelRows(db, scene.id, project.id, DRUM);
    expect(rows.map((r) => r.id)).toEqual([synth.id]);
    // The query returns it; sameScenePortBlocked is what disables it for Drum.
    expect(sameScenePortBlocked(DRUM, rows[0].plugin_id, rows[0].role, rows[0].layer_family)).toBe(true);
  });
});
