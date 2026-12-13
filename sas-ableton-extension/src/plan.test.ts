/**
 * Tests for the pure materialization planner. Runnable with `npm test`
 * (node:test). No Ableton SDK required — this is the load-bearing mapping logic.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { planMaterialization, beatsPerBar } from './plan';
import type { AbletonExportManifest } from './bundle-types';

function sampleManifest(): AbletonExportManifest {
  const drums = {
    name: 'Drums',
    layer: 'drums' as const,
    role: 'kicks',
    audio: '01-verse/audio/Drums.wav',
    midi: '01-verse/midi/Drums.mid',
    notes: [{ pitch: 36, startBeat: 0, durationBeats: 1, velocity: 100 }],
  };
  const loop = { name: 'Loop 1', layer: 'loops' as const, role: null, audio: '01-verse/audio/Loop 1.wav' };
  return {
    schemaVersion: 1,
    generator: 'test',
    exportedAt: '2026-06-06T00:00:00.000Z',
    project: 'My Set',
    tempoBpm: 128,
    scenes: [
      { name: 'Verse', bars: 8, tempoBpm: 90, timeSig: [4, 4], key: 'G major', tracks: [drums, loop] },
      { name: 'Drop', bars: 16, tempoBpm: 128, timeSig: [4, 4], key: null, tracks: [drums, loop] },
    ],
  };
}

test('beatsPerBar handles common signatures', () => {
  assert.equal(beatsPerBar([4, 4]), 4);
  assert.equal(beatsPerBar([6, 8]), 3);
  assert.equal(beatsPerBar([3, 4]), 3);
});

test('planMaterialization maps layers to tracks and clips', () => {
  const plan = planMaterialization(sampleManifest(), (rel) => `/bundle/${rel}`);

  assert.equal(plan.tempoBpm, 128);
  assert.deepEqual(plan.scenes, ['Verse', 'Drop']);

  // Each MIDI layer → audio track + "<name> MIDI" track; loop → audio only.
  // Tracks are created once and reused across both scenes (rows).
  assert.deepEqual(
    plan.tracks.map((t) => `${t.kind}:${t.name}`),
    ['audio:Drums', 'midi:Drums MIDI', 'audio:Loop 1']
  );

  // 3 clips per scene × 2 scenes.
  assert.equal(plan.clips.length, 6);

  const drumsAudioVerse = plan.clips.find(
    (c) => c.kind === 'audio' && c.trackIndex === 0 && c.sceneIndex === 0
  );
  assert.ok(drumsAudioVerse);
  assert.equal(drumsAudioVerse.audioPath, '/bundle/01-verse/audio/Drums.wav');
  assert.equal(drumsAudioVerse.lengthBeats, 8 * 4);
  assert.equal(drumsAudioVerse.name, 'Verse');

  const drumsMidiVerse = plan.clips.find((c) => c.kind === 'midi' && c.sceneIndex === 0);
  assert.ok(drumsMidiVerse);
  assert.equal(drumsMidiVerse.notes?.length, 1);
  assert.equal(drumsMidiVerse.notes?.[0].pitch, 36);

  // The "Drop" row reuses the same track columns and gets 16-bar clips.
  const drumsAudioDrop = plan.clips.find(
    (c) => c.kind === 'audio' && c.trackIndex === 0 && c.sceneIndex === 1
  );
  assert.equal(drumsAudioDrop?.lengthBeats, 16 * 4);
});

test('midi-only track yields a MIDI track only; 6/8 uses 3 beats per bar', () => {
  const manifest = {
    schemaVersion: 1,
    generator: 't',
    exportedAt: '2026-06-07T00:00:00.000Z',
    project: 'P',
    tempoBpm: 120,
    scenes: [
      {
        name: 'S',
        bars: 2,
        tempoBpm: 120,
        timeSig: [6, 8],
        key: null,
        tracks: [
          {
            name: 'Lead',
            layer: 'synths',
            role: 'lead',
            notes: [{ pitch: 60, startBeat: 0, durationBeats: 1, velocity: 90 }],
          },
        ],
      },
    ],
  } as AbletonExportManifest;

  const plan = planMaterialization(manifest, (r) => `/b/${r}`);
  assert.deepEqual(
    plan.tracks.map((t) => `${t.kind}:${t.name}`),
    ['midi:Lead MIDI'],
  );
  assert.equal(plan.clips.length, 1);
  assert.equal(plan.clips[0].kind, 'midi');
  assert.equal(plan.clips[0].lengthBeats, 2 * 3); // 6/8 → 3 beats per bar
});

test('a mixed-meter scene keeps the Set grid and exact clip-relative quarter-note positions', () => {
  const manifest = sampleManifest();
  const verse = {
    ...manifest.scenes[0],
    bars: 2,
    timeSignature: '4/4',
    tracks: [{
      ...manifest.scenes[0].tracks[0],
      notes: [{ pitch: 36, startBeat: 1.25, durationBeats: 0.5, velocity: 100 }],
    }],
  };
  const bridge = {
    ...verse,
    name: 'Bridge',
    timeSignature: '6/8',
    tracks: [{
      ...verse.tracks[0],
      audio: '02-bridge/audio/Drums.wav',
      midi: '02-bridge/midi/Drums.mid',
      notes: [
        { pitch: 38, startBeat: 0.75, durationBeats: 0.25, velocity: 90 },
        { pitch: 42, startBeat: 4.5, durationBeats: 0.75, velocity: 85 },
      ],
    }],
  };
  const plan = planMaterialization({ ...manifest, scenes: [verse, bridge] }, (relative) => `/bundle/${relative}`);
  const midi = plan.clips.filter((clip) => clip.kind === 'midi');

  assert.deepEqual(plan.scenes, ['Verse', 'Bridge']);
  assert.deepEqual(midi.map(({ sceneIndex, trackIndex, lengthBeats }) => ({ sceneIndex, trackIndex, lengthBeats })), [
    { sceneIndex: 0, trackIndex: 1, lengthBeats: 8 },
    { sceneIndex: 1, trackIndex: 1, lengthBeats: 8 },
  ]);
  assert.deepEqual(midi.map(({ notes }) => notes), [
    [{ pitch: 36, startBeat: 1.25, durationBeats: 0.5, velocity: 100 }],
    [
      { pitch: 38, startBeat: 0.75, durationBeats: 0.25, velocity: 90 },
      { pitch: 42, startBeat: 4.5, durationBeats: 0.75, velocity: 85 },
    ],
  ]);
});

test('planMaterialization carries per-track mix onto the AUDIO track only', () => {
  const manifest = {
    schemaVersion: 1,
    generator: 't',
    exportedAt: '2026-06-07T00:00:00.000Z',
    project: 'P',
    tempoBpm: 120,
    scenes: [
      {
        name: 'S',
        bars: 4,
        tempoBpm: 120,
        timeSig: [4, 4],
        key: null,
        tracks: [
          {
            name: 'Bass',
            layer: 'instruments',
            role: 'bass',
            audio: 'audio/Bass.wav',
            notes: [{ pitch: 40, startBeat: 0, durationBeats: 1, velocity: 100 }],
            mix: { volume: 0.6, pan: -0.5 },
          },
        ],
      },
    ],
  } as AbletonExportManifest;

  const plan = planMaterialization(manifest, (p) => p);
  const audio = plan.tracks.find((t) => t.kind === 'audio' && t.name === 'Bass');
  const midi = plan.tracks.find((t) => t.kind === 'midi' && t.name === 'Bass MIDI');
  // Mix rides the audio track (the one that makes sound)…
  assert.deepEqual(audio?.mix, { volume: 0.6, pan: -0.5 });
  // …not the device-less MIDI track.
  assert.equal(midi?.mix, undefined);
});
