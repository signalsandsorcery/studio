/**
 * S-027 parity for the loops bus outside the live mix.
 *
 * S3 — the anchor census gives sample rows the loops panel's id as owner, so a
 * loops-bus fader reaches every reader that keys the bus by plugin_id. (S-591C:
 * the arranger push / heartbeat halves went with the cloud push.)
 *
 * S4 — Ableton: an engaged loops bus exports a `layer: 'loops'` recipe
 * (informational, `bakedIntoStems: false`), like every other panel bus.
 */
import { randomUUID } from 'crypto';
import type Database from 'better-sqlite3';

import { censusSceneTracks } from '../../anchor-mix-service';
import { readBusRecipesFromDb } from '../../ableton-export-service';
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

describe('S-027 S4: the Ableton loops bus recipe', () => {
  async function withBlob(pluginId: string, value: string): Promise<{ db: Database.Database; projectId: string; sceneId: string }> {
    const db = await createTestDatabase();
    const project = seedProject(db, { tempo: 120 });
    const scene = seedScene(db, project.id, { length_bars: 4 });
    db.prepare(
      `INSERT INTO plugin_data (id, plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, ?, 'scene', ?, 'panelBus', ?)`
    ).run(randomUUID(), pluginId, project.id, scene.id, value);
    return { db, projectId: project.id, sceneId: scene.id };
  }

  it('an engaged loops blob emits a layer "loops" recipe, dry of the stems', async () => {
    const blob = {
      version: 1,
      engaged: true,
      volume: -3,
      muted: false,
      soloed: false,
      fx: [{ pluginId: '4467', name: 'TDR Kotelnikov', enabled: true, rawState: 'KOTEL' }],
    };
    const { db, projectId, sceneId } = await withBlob(LOOPS, JSON.stringify(blob));

    expect(readBusRecipesFromDb(db, projectId, sceneId)).toEqual([
      {
        layer: 'loops',
        volume: -3,
        muted: false,
        soloed: false,
        fx: [{ name: 'TDR Kotelnikov', pluginId: '4467', enabled: true, state: 'KOTEL' }],
        bakedIntoStems: false,
      },
    ]);
    db.close();
  });

  it('a disengaged or malformed loops blob emits nothing', async () => {
    for (const value of [JSON.stringify({ engaged: false }), '{not json']) {
      const { db, projectId, sceneId } = await withBlob(LOOPS, value);
      expect(readBusRecipesFromDb(db, projectId, sceneId)).toEqual([]);
      db.close();
    }
  });

  it('the MIDI panels keep their layers (drums → "drums")', async () => {
    const { db, projectId, sceneId } = await withBlob(
      DRUMS,
      JSON.stringify({ version: 1, engaged: true, volume: 0, muted: false, soloed: false, fx: [] })
    );
    expect(readBusRecipesFromDb(db, projectId, sceneId).map((r) => r.layer)).toEqual(['drums']);
    db.close();
  });
});
