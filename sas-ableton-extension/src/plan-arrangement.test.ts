/**
 * Tests for the arrangement-import planner. Runnable with `npm test`
 * (node:test). The SDK invariants under test: looping ⇒ warped, the 0.25-beat
 * clip minimum, marker emission rules, and the fader dB mapping anchors.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { dbToLiveVolumeParam, planArrangementImport } from './plan-arrangement';
import type { ArrangementManifest } from './bundle-types';

function sampleManifest(): ArrangementManifest {
  return {
    schemaVersion: 1,
    kind: 'arrangement',
    generator: 'test',
    exportedAt: '2026-08-06T00:00:00.000Z',
    project: 'jazz-funk',
    draftId: 'draft-1234',
    contractHash: 'ch',
    tempoBpm: 112,
    tracks: [
      { ref: 'master', name: 'S&S Reference Mix', gainDb: 0, muted: true },
      { ref: 'r_kick', name: 'kick', gainDb: -3, muted: false },
      { ref: 'r_keys', name: 'rhodes · keys', gainDb: 0, muted: false },
    ],
    clips: [
      // looped section clip with a mid-loop source offset
      {
        trackRef: 'r_kick', fileRel: 'stems/r_kick.wav', startQn: 0, durationQn: 64,
        looped: true, startMarkerQn: 8, endMarkerQn: 32, loopStartQn: 0, loopEndQn: 32,
        label: 'blk_01 groove',
      },
      // one-shot with source offset → unwarped, markers with looping:false
      {
        trackRef: 'r_keys', fileRel: 'stems/r_keys.wav', startQn: 8, durationQn: 16,
        looped: false, startMarkerQn: 8, endMarkerQn: 24, loopStartQn: 0, loopEndQn: 32,
        label: 'blk_01 keys',
      },
      // plain full-file clip from source start → NO loopSettings at all
      {
        trackRef: 'master', fileRel: 'master/master.m4a', startQn: 0, durationQn: 112,
        looped: false, startMarkerQn: 0, endMarkerQn: 112, loopStartQn: 0, loopEndQn: 112,
        label: 'reference',
      },
      // sub-minimum clip → dropped with a warning
      {
        trackRef: 'r_kick', fileRel: 'stems/r_kick.wav', startQn: 70, durationQn: 0.1,
        looped: false, startMarkerQn: 0, endMarkerQn: 0.1, loopStartQn: 0, loopEndQn: 32,
        label: 'too-short',
      },
      // unknown track → dropped with a warning
      {
        trackRef: 'r_ghost', fileRel: 'stems/r_ghost.wav', startQn: 0, durationQn: 4,
        looped: false, startMarkerQn: 0, endMarkerQn: 4, loopStartQn: 0, loopEndQn: 8,
        label: 'ghost',
      },
    ],
    cuePoints: [
      { timeQn: 0, name: 'GROOVE' },
      { timeQn: 64, name: 'PEAK' },
    ],
    totalQn: 112,
    warnings: ['from-exporter'],
  };
}

test('looping clips are warped; one-shots are not', () => {
  const plan = planArrangementImport(sampleManifest(), (rel) => `/b/${rel}`);
  const looped = plan.clips.find((c) => c.name === 'blk_01 groove');
  assert.ok(looped);
  assert.equal(looped.args.isWarped, true);
  assert.equal(looped.args.loopSettings?.looping, true);
  assert.equal(looped.args.loopSettings?.startMarker, 8);
  assert.equal(looped.args.loopSettings?.loopEnd, 32);

  const oneShot = plan.clips.find((c) => c.name === 'blk_01 keys');
  assert.ok(oneShot);
  assert.equal(oneShot.args.isWarped, false);
  assert.equal(oneShot.args.loopSettings?.looping, false);
  assert.equal(oneShot.args.loopSettings?.loopStart, 8);
  assert.equal(oneShot.args.loopSettings?.loopEnd, 24);
});

test('plain full-file clips omit loopSettings entirely', () => {
  const plan = planArrangementImport(sampleManifest(), (rel) => `/b/${rel}`);
  const reference = plan.clips.find((c) => c.name === 'reference');
  assert.ok(reference);
  assert.equal(reference.args.loopSettings, undefined);
  assert.equal(reference.args.startTime, 0);
  assert.equal(reference.args.duration, 112);
});

test('drops sub-minimum and unknown-track clips with warnings', () => {
  const plan = planArrangementImport(sampleManifest(), (rel) => `/b/${rel}`);
  assert.equal(plan.clips.length, 3);
  assert.ok(plan.warnings.some((w) => w.includes('0.25-beat')));
  assert.ok(plan.warnings.some((w) => w.includes('unknown track')));
  assert.ok(plan.warnings.includes('from-exporter'));
});

test('tracks keep manifest order; volume set only for non-zero gains', () => {
  const plan = planArrangementImport(sampleManifest(), (rel) => `/b/${rel}`);
  assert.deepEqual(
    plan.tracks.map((t) => t.name),
    ['S&S Reference Mix', 'kick', 'rhodes · keys'],
  );
  assert.equal(plan.tracks[0].muted, true);
  assert.equal(plan.tracks[0].volumeParam, null); // 0 dB → untouched fader
  assert.equal(plan.tracks[2].volumeParam, null);
  assert.ok(plan.tracks[1].volumeParam !== null && plan.tracks[1].volumeParam < 0.85);
});

test('resolvePath is applied and cue points pass through', () => {
  const plan = planArrangementImport(sampleManifest(), (rel) => `/bundles/x/${rel}`);
  assert.equal(plan.clips[0].audioPath, '/bundles/x/stems/r_kick.wav');
  assert.deepEqual(plan.cuePoints, [
    { time: 0, name: 'GROOVE' },
    { time: 64, name: 'PEAK' },
  ]);
  assert.equal(plan.tempoBpm, 112);
});

test('a LOCAL bundle (S-062): full-length stems at 0 dB, centred, unwarped; editable layers muted; locators; no fader mapping', () => {
  const local: ArrangementManifest = {
    ...sampleManifest(),
    source: 'local',
    sampleRate: 48000,
    tracks: [
      { ref: 'drums', name: 'Drums', gainDb: 0, muted: false, kind: 'stem' },
      { ref: 'kick-pre', name: 'Kick (Verse) · pre-bus', gainDb: 0, muted: true, kind: 'editable', note: 'bypasses the Drums bus chain' },
      { ref: 'lead', name: 'Lead (Hook)', gainDb: -2, muted: false, kind: 'stem' },
    ],
    clips: [
      { trackRef: 'drums', fileRel: 'stems/01 Drums.wav', startQn: 0, durationQn: 96, looped: false, startMarkerQn: 0, endMarkerQn: 96, loopStartQn: 0, loopEndQn: 96, label: 'Drums' },
      { trackRef: 'kick-pre', fileRel: 'editable/01 Kick (Verse).wav', startQn: 0, durationQn: 96, looped: false, startMarkerQn: 0, endMarkerQn: 96, loopStartQn: 0, loopEndQn: 96, label: 'Kick (Verse)' },
      { trackRef: 'lead', fileRel: 'stems/02 Lead (Hook).wav', startQn: 0, durationQn: 96, looped: false, startMarkerQn: 0, endMarkerQn: 96, loopStartQn: 0, loopEndQn: 96, label: 'Lead (Hook)' },
    ],
    cuePoints: [
      { timeQn: 0, name: 'Verse 1' },
      { timeQn: 64, name: 'Hook 1' },
    ],
    totalQn: 96,
    warnings: [],
  };
  const plan = planArrangementImport(local, (rel) => `/b/${rel}`);
  assert.deepEqual(plan.tracks.map((t) => [t.name, t.muted, t.volumeParam]), [
    ['Drums', false, null],
    ['Kick (Verse) · pre-bus', true, null],
    ['Lead (Hook)', false, null], // a stray gain is never mapped onto Live's fader…
  ]);
  assert.ok(plan.warnings.some((w) => w.includes('gain -2 dB ignored'))); // …and says so
  for (const clip of plan.clips) {
    assert.equal(clip.args.isWarped, false);
    assert.equal(clip.args.startTime, 0);
    assert.equal(clip.args.duration, 96);
    assert.equal('loopSettings' in clip.args, false);
  }
  assert.deepEqual(plan.cuePoints, [
    { time: 0, name: 'Verse 1' },
    { time: 64, name: 'Hook 1' },
  ]);
});

test('dbToLiveVolumeParam hits the known fader anchors and is monotonic', () => {
  assert.ok(Math.abs(dbToLiveVolumeParam(0) - 0.85) < 1e-9);
  assert.ok(Math.abs(dbToLiveVolumeParam(6) - 1.0) < 1e-9);
  assert.equal(dbToLiveVolumeParam(12), 1.0); // clamped
  let prev = -1;
  for (let db = -24; db <= 6; db += 1) {
    const v = dbToLiveVolumeParam(db);
    assert.ok(v > prev);
    prev = v;
  }
});
