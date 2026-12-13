/**
 * @jest-environment node
 *
 * S-374 (D-166) — a scene's LEVEL in the arrangement. It folds where the scene editor applies it:
 * after the panel buses — into each of the scene's bus volumes and each UNBUSSED layer's fader,
 * never into lane gain — so a bus compressor sees the same input in both players. A guest layer
 * follows its HOME scene's level, like its home bus. "Match scene levels" (sceneGains) is untouched.
 *
 *   - the mix snapshot (real migrated SQLite + panelBus blobs + the 'sas.scene' level rows);
 *   - the planner: 0 dB everywhere plans BIT-IDENTICALLY to the S-373 goldens (captured under contract
 *     0.11.1, before scene levels existed); a level moves only that scene's bus volumes and unbussed
 *     faders, by exactly the level;
 *   - the mix snapshot (S-591C: the live mix sync cases went with the legacy arrangement runtime);
 *   - D-167: Match scene levels writes the level, so it measures the chain WITHOUT it (idempotent).
 *
 * S-591C: the planner cases went with the removed legacy planner, the Match case with the removed kick-match-service.
 */
import { writeSceneLevelDb } from '../../scene-level-store';
import { buildSceneCatalog } from '../arrangement-catalog';
import { busVolumeOutDb, layerFaderOutDb, readMixSnapshot, type ArrangementMixSnapshot, type BusMix, type LayerMix } from '../arrangement-mix';
import { seedArrangerProject, type SeededArrangerProject } from './arranger-stem-fixtures';

const DRUMS = '@signalsandsorcery/drum-generator';
const LOOPS = '@signalsandsorcery/loops';

// ── the planner over the contract's literal scenarios (the S-373 goldens) ─────────────────────────

// ── the DB snapshot, Match ─────────────────────────────────────────────────────────

let p: SeededArrangerProject;

function writeBus(sceneId: string, pluginId: string, volume: number): void {
  p.db.prepare(
    `INSERT INTO plugin_data (plugin_id, project_id, scope, scope_id, key, value) VALUES (?, ?, 'scene', ?, 'panelBus', ?)`
  ).run(pluginId, p.projectId, sceneId, JSON.stringify({ version: 1, engaged: true, volume, muted: false, soloed: false, fx: [] }));
}
const snapshot = (): ArrangementMixSnapshot => readMixSnapshot(p.db, p.projectId, buildSceneCatalog(p.db, p.projectId));

beforeEach(async () => {
  p = await seedArrangerProject('scene-level');
  // Scene A: both synth tracks on the drums bus, the loop on the loops bus. Scene B: b1 unbussed.
  p.db.prepare(`UPDATE tracks SET plugin_id = ? WHERE project_id = ? AND scene_id = ?`).run(DRUMS, p.projectId, p.sceneA);
  writeBus(p.sceneA, DRUMS, -3);
  writeBus(p.sceneA, LOOPS, 0);
});
afterEach(() => {
  p.destroy();
});

describe('the mix snapshot', () => {
  it('no level anywhere: no sceneLevelDb key at all (the snapshot the plan is built from is as before)', () => {
    const snap = snapshot();
    for (const layer of snap.layers.values()) expect(Object.keys(layer)).not.toContain('sceneLevelDb');
    for (const bus of snap.buses.values()) expect(Object.keys(bus)).not.toContain('sceneLevelDb');
  });

  it('a level rides that scene\'s buses and layers only; raw fader / bus volume stay the composer\'s', () => {
    writeSceneLevelDb(p.db, p.projectId, p.sceneA, -6);
    writeSceneLevelDb(p.db, p.otherProjectId, p.sceneB, -9); // another project's row: invisible here
    const snap = snapshot();
    const drums = snap.buses.get(`${p.sceneA}|${DRUMS}`) as BusMix;
    expect(drums).toMatchObject({ volumeDb: -3, sceneLevelDb: -6 });
    expect(busVolumeOutDb(drums)).toBe(-9);
    const a1 = snap.layers.get(p.tracks.a1) as LayerMix;
    expect(a1.busKey).toBe(`${p.sceneA}|${DRUMS}`);
    expect(layerFaderOutDb(a1)).toBe(a1.faderDb); // bussed: the bus carries it
    const b1 = snap.layers.get(p.tracks.b1) as LayerMix;
    expect(b1.busKey).toBeNull();
    expect(layerFaderOutDb(b1)).toBe(b1.faderDb); // scene B has no level
  });
});
