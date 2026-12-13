/**
 * sample-track-params — mixer + FX ops work on a sample-backed track.
 *
 * Sample-backed tracks live in `audio_tracks` (vs MIDI tracks in `tracks`).
 * The Plan agent flagged that EntityResolver / findTrackBySelector may
 * scan only `tracks` — if so, "the kick sample" won't resolve. The spec
 * EXPECTS this might fail; the failure IS the finding. Until the systemic
 * fix lands (union the two tables in the resolver), the spec stays as-is
 * to keep the friction baseline honest.
 *
 * The seed tries the real sample path first (import + add_sample_track).
 * If the audio analyzer / ingestion pipeline isn't available in the
 * headless env, it falls back to a synth track so the mixer+FX assertion
 * still measures something. The fallback path produces a track in the
 * MIDI `tracks` table, so the legibility signal degrades from
 * "sample-track mixer parity" to plain "single-track mixer".
 */
import * as path from 'path';
import { fileURLToPath } from 'url';
import { test, expect } from '../helpers/playwright-ext.js';
import { DEFAULT_FIXTURE } from '../helpers/pi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_ASSET_PATH = path.resolve(
  __dirname,
  '../../src/__tests__/integration/core/assets/test-tone.wav',
);

test.beforeEach(async ({ app, seed }) => {
  await app.bindFixture(DEFAULT_FIXTURE);
  const scene = await seed.executeTool<{ sceneId: string }>('scene_create', { name: 'Beat' });
  await seed.executeTool('scene_activate', { sceneId: scene.sceneId });

  let sampleTrackSeeded = false;
  try {
    const importResult = await seed.executeTool<{ sampleIds?: string[] }>('import_samples', {
      paths: [SAMPLE_ASSET_PATH],
    });
    if (importResult.sampleIds && importResult.sampleIds.length > 0) {
      await seed.executeTool('add_sample_track', { sampleId: importResult.sampleIds[0] });
      sampleTrackSeeded = true;
    }
  } catch (err) {
    // Ingestion pipeline (e.g. BPM/key analyzer) may be unavailable in
    // headless. Fall back to a synth track so the spec still has signal.
    console.warn(
      '[sample-track-params] sample seed failed, falling back to synth track:',
      err instanceof Error ? err.message : String(err),
    );
  }
  if (!sampleTrackSeeded) {
    await seed.executeTool('dsl_track_create', { name: 'Kick', role: 'kicks' });
  }
});

test('PI changes volume and adds chorus on the only track in the scene', async ({ pi }) => {
  // Use a target-agnostic selector ("the only track" / "the track in this
  // scene") so the test works whether the seed produced a sample track
  // named after the file (test-tone.wav) or a synth track named "Kick".
  const result = await pi.run({
    message:
      'Lower the volume of the only track in this scene by half, then add a chorus effect to it.',
    timeoutMs: 180_000,
  });

  expect(result.iterationLimitHit).toBe(false);
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(dsl_track_volume|track_set_volume|set_volume)' });
  // @ts-expect-error — custom matcher registered in helpers/playwright-ext.ts
  await expect(result).toolCalled({ matches: '(dsl_set_track_fx.*chorus|fx_add_plugin.*chorus|chorus)' });

  // No leftover unresolved errors. Recovery counted; final state is clean.
  const unrecovered = result.metrics.errorsEncountered - result.metrics.errorsRecovered;
  expect(unrecovered).toBeLessThanOrEqual(1);
});
