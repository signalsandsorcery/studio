/**
 * Tests for the pure scene-selection logic (picker → synthetic manifest).
 * Runnable with `npm test` (node:test). No Ableton SDK required.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';

import {
  buildSelectedManifest,
  parsePickerResult,
  renderPickerHtml,
  type BundleEntry,
} from './select';
import { planMaterialization } from './plan';
import type { AbletonExportManifest } from './bundle-types';

function manifest(
  project: string,
  scenes: Array<{ name: string; bpm: number }>,
  manifestBpm = 120,
): AbletonExportManifest {
  return {
    schemaVersion: 1,
    generator: 'test',
    exportedAt: '2026-06-07T00:00:00.000Z',
    project,
    tempoBpm: manifestBpm,
    scenes: scenes.map((s) => ({
      name: s.name,
      bars: 4,
      tempoBpm: s.bpm,
      timeSig: [4, 4],
      key: null,
      tracks: [
        {
          name: 'Drums',
          layer: 'drums',
          role: 'kicks',
          audio: `audio/${s.name}.wav`,
          midi: `midi/${s.name}.mid`,
          notes: [{ pitch: 36, startBeat: 0, durationBeats: 1, velocity: 100 }],
        },
      ],
    })),
  } as AbletonExportManifest;
}

/**
 * Platform-correct absolute path for an expected bundle file. Fixture bundleDirs
 * are POSIX-style; on Windows `path.resolve` roots them at the current drive
 * (`C:\exports\…`), so expectations must be computed the same way — the tests
 * assert WHICH bundleDir a path is rooted at, not the separator style.
 */
function abs(bundleDir: string, rel: string): string {
  return path.resolve(bundleDir, rel);
}

function catalog(): BundleEntry[] {
  return [
    // index 0 = newest (findAllBundles sorts newest-first)
    { bundleDir: '/exports/Newer', manifest: manifest('Newer', [{ name: 'Hook', bpm: 100 }], 160) },
    {
      bundleDir: '/exports/Older',
      manifest: manifest('Older', [
        { name: 'Verse', bpm: 90 },
        { name: 'Drop', bpm: 128 },
        { name: 'Outro', bpm: 95 },
      ]),
    },
  ];
}

test('buildSelectedManifest picks a single-bundle subset, in order, with absolute paths', () => {
  const cat = catalog();
  // Verse (0) + Outro (2) from the Older bundle (index 1) — skip Drop.
  const m = buildSelectedManifest(cat, [
    { bundleIndex: 1, sceneIndex: 0 },
    { bundleIndex: 1, sceneIndex: 2 },
  ]);
  assert.deepEqual(m.scenes.map((s) => s.name), ['Verse', 'Outro']);
  assert.equal(m.scenes[0].tracks[0].audio, abs('/exports/Older', 'audio/Verse.wav'));
  assert.equal(m.scenes[0].tracks[0].midi, abs('/exports/Older', 'midi/Verse.mid'));
  assert.equal(m.scenes[1].tracks[0].audio, abs('/exports/Older', 'audio/Outro.wav'));
  assert.equal(m.tempoBpm, 120); // project-global tempo of the bundle (Older), NOT the scene's 90
});

test('buildSelectedManifest spans bundles, each path rooted at its own bundleDir', () => {
  const cat = catalog();
  const m = buildSelectedManifest(cat, [
    { bundleIndex: 0, sceneIndex: 0 }, // Newer / Hook
    { bundleIndex: 1, sceneIndex: 1 }, // Older / Drop
  ]);
  assert.deepEqual(m.scenes.map((s) => s.name), ['Hook', 'Drop']);
  assert.equal(m.scenes[0].tracks[0].audio, abs('/exports/Newer', 'audio/Hook.wav'));
  assert.equal(m.scenes[1].tracks[0].audio, abs('/exports/Older', 'audio/Drop.wav'));
  assert.equal(m.project, 'Newer + Older');
  assert.equal(m.tempoBpm, 160); // project-global tempo of the FIRST selected bundle (Newer), not Hook's 100
});

test('synthetic manifest threads through planMaterialization with absolute audio paths', () => {
  const cat = catalog();
  const m = buildSelectedManifest(cat, [{ bundleIndex: 1, sceneIndex: 1 }]);
  const plan = planMaterialization(m, (p) => p);
  const audio = plan.clips.find((c) => c.kind === 'audio');
  assert.ok(audio);
  assert.equal(audio.audioPath, abs('/exports/Older', 'audio/Drop.wav'));
});

test('buildSelectedManifest throws on empty selection', () => {
  assert.throws(() => buildSelectedManifest(catalog(), []));
});

test('multi-scene selection → one distinct Session row per scene, tracks shared as columns', () => {
  const cat = catalog();
  // All 3 scenes of the Older bundle; each shares a "Drums" track (same name).
  const m = buildSelectedManifest(cat, [
    { bundleIndex: 1, sceneIndex: 0 },
    { bundleIndex: 1, sceneIndex: 1 },
    { bundleIndex: 1, sceneIndex: 2 },
  ]);
  const plan = planMaterialization(m, (p) => p);

  // 3 rows, in selection order — materialize() places clip[i] at row (sceneBase + sceneIndex).
  assert.deepEqual(plan.scenes, ['Verse', 'Drop', 'Outro']);

  // Audio clips occupy DISTINCT rows (sceneIndex 0,1,2)…
  const audioClips = plan.clips.filter((c) => c.kind === 'audio');
  assert.deepEqual(audioClips.map((c) => c.sceneIndex), [0, 1, 2]);
  // …on a SINGLE shared "Drums" column (deduped by name) — i.e. rows, not collisions.
  assert.equal(new Set(audioClips.map((c) => c.trackIndex)).size, 1);
});

test('parsePickerResult validates, preserves order, dedups, drops stale/malformed', () => {
  const cat = catalog();
  assert.deepEqual(parsePickerResult('["1:0","0:0"]', cat), [
    { bundleIndex: 1, sceneIndex: 0 },
    { bundleIndex: 0, sceneIndex: 0 },
  ]);
  assert.deepEqual(parsePickerResult('[]', cat), []); // cancel
  assert.deepEqual(parsePickerResult('not json', cat), []); // malformed
  assert.deepEqual(parsePickerResult('{"a":1}', cat), []); // not an array
  assert.deepEqual(parsePickerResult('["9:9","1:99","x:y"]', cat), []); // all out of range
  assert.deepEqual(parsePickerResult('["1:1","1:1"]', cat), [{ bundleIndex: 1, sceneIndex: 1 }]); // dup
});

test('renderPickerHtml lists every scene and pre-checks only the newest bundle', () => {
  const html = renderPickerHtml(catalog());
  for (const name of ['Newer', 'Older', 'Hook', 'Verse', 'Drop', 'Outro']) {
    assert.ok(html.includes(name), `missing "${name}"`);
  }
  // a checkbox value per scene
  assert.ok(html.includes('value="0:0"'));
  assert.ok(html.includes('value="1:2"'));
  // newest bundle (index 0) pre-checked; older bundle (index 1) not
  assert.ok(/value="0:0"[^>]*checked/.test(html), 'newest should be pre-checked');
  assert.ok(!/value="1:0"[^>]*checked/.test(html), 'older should not be pre-checked');
});
