/**
 * S-027 parity for the loops bus outside the live mix.
 *
 * S3 — the anchor census gives sample rows the loops panel's id as owner, so a
 * loops-bus fader reaches every reader that keys the bus by plugin_id. (S-591C:
 * the arranger push / heartbeat halves went with the cloud push.)
 */
import { censusSceneTracks } from '../../anchor-mix-service';
import { createTestDatabase, seedProject, seedScene, seedSampleTrack, seedTrack } from '../../../../test/helpers/create-test-database';

const LOOPS = '@signalsandsorcery/loops';
const DRUMS = '@signalsandsorcery/drum-generator';

describe('S-027 S3: the loops bus owner in the anchor census', () => {
  it('the anchor census gives sample rows the loops panel as owner (stems keep none)', async () => {
    const db = await createTestDatabase();
    const project = seedProject(db, { tempo: 120 });
    const scene = seedScene(db, project.id, { length_bars: 4 });
    seedTrack(db, { project_id: project.id, scene_id: scene.id, engine_track_id: 'e-kick', display_name: 'Kick', plugin_id: DRUMS });
    const loop = seedSampleTrack(db, { project_id: project.id, scene_id: scene.id, engine_track_id: 'e-loop', display_name: 'Loop' });

    const rows = censusSceneTracks(db, project.id, scene.id);

    expect(rows.find((r) => r.id === loop.id)?.plugin_id).toBe(LOOPS);
    expect(rows.find((r) => r.display_name === 'Kick')?.plugin_id).toBe(DRUMS);
    db.close();
  });
});
