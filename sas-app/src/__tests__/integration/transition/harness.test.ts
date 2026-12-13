/**
 * Smoke test for the transition integration-test harness itself.
 * Proves that createHarness() boots cleanly against the real migration chain,
 * seeds both scenes with the expected row counts, and writes valid fixture WAVs.
 * All other transition integration tests build on this harness — if this test
 * breaks, fix the harness first.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createHarness, writeFixtureWav, FakeAudioEngine } from './harness';

describe('Transition integration test harness', () => {
  it('seeds two scenes with 3 layers each and matching chord progressions', async () => {
    const h = await createHarness({ testName: 'boot' });
    try {
      expect(h.sceneA.name).toBe('Scene A');
      expect(h.sceneB.name).toBe('Scene B');
      expect(h.sceneA.layers).toHaveLength(3);
      expect(h.sceneB.layers).toHaveLength(3);
      expect(h.sceneA.bars).toBe(4);
      expect(h.sceneA.chords['1']).toEqual(['C#:min', 'C#:min', 'C#:min', 'C#:min']);
      expect(h.sceneB.chords['3']).toEqual(['D#:dim', 'D#:dim', 'G#:7', 'G#:7']);

      // All fixture WAVs exist and are non-empty
      for (const layer of [...h.sceneA.layers, ...h.sceneB.layers]) {
        const stat = fs.statSync(layer.assetPath);
        expect(stat.size).toBeGreaterThan(44);   // at least header + some PCM
      }

      // DB shape: project + 2 scenes + 6 tracks + 2 chord progressions
      const projects = h.db.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number };
      const scenes = h.db.prepare('SELECT COUNT(*) AS c FROM loop_sections').get() as { c: number };
      const tracks = h.db.prepare('SELECT COUNT(*) AS c FROM tracks').get() as { c: number };
      const chords = h.db.prepare('SELECT COUNT(*) AS c FROM chord_progressions').get() as { c: number };
      expect(projects.c).toBe(1);
      expect(scenes.c).toBe(2);
      expect(tracks.c).toBe(6);
      expect(chords.c).toBe(2);

      // Every layer has a distinct engine_track_id so tests can filter by it.
      const engineIds = [...h.sceneA.layers, ...h.sceneB.layers].map(l => l.engineTrackId);
      expect(new Set(engineIds).size).toBe(6);
    } finally {
      h.destroy();
    }
  });

  it('writes WAVs with deterministic duration for 120 BPM × 4 bars × 4/4 = 8 s', async () => {
    const h = await createHarness({ testName: 'wavdur' });
    try {
      const layer = h.sceneA.layers[0];
      const buf = fs.readFileSync(layer.assetPath);
      // PCM data size = total bytes - 44 header. frames = size / 4 (2ch × 2byte). sr=44100.
      const pcmBytes = buf.length - 44;
      const frames = pcmBytes / 4;
      const expectedFrames = 44100 * 8;
      expect(Math.abs(frames - expectedFrames)).toBeLessThan(10);   // ±10 samples tolerance
    } finally {
      h.destroy();
    }
  });

  it('FakeAudioEngine produces different WAVs for different trackIds filters', async () => {
    const h = await createHarness({ testName: 'fakeengine' });
    try {
      const engine = new FakeAudioEngine(h.tmpDir);
      const r1 = await engine.sceneRenderOnly(h.sceneA.sceneId, {
        trackIds: [h.sceneA.layers[0].engineTrackId],
      });
      const r2 = await engine.sceneRenderOnly(h.sceneA.sceneId, {
        trackIds: [h.sceneA.layers[1].engineTrackId],
      });
      expect(r1.outputPath).not.toBe(r2.outputPath);
      const bytes1 = fs.readFileSync(r1.outputPath);
      const bytes2 = fs.readFileSync(r2.outputPath);
      expect(bytes1.equals(bytes2)).toBe(false);
      expect(engine.renderCalls).toHaveLength(2);
    } finally {
      h.destroy();
    }
  });

  it('writeFixtureWav standalone produces a valid RIFF header', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-harness-wav-test-'));
    try {
      const out = path.join(tmp, 't.wav');
      writeFixtureWav(out, { bpm: 120, bars: 4, frequencyHz: 440, role: 'pad' });
      const buf = fs.readFileSync(out);
      expect(buf.slice(0, 4).toString('ascii')).toBe('RIFF');
      expect(buf.slice(8, 12).toString('ascii')).toBe('WAVE');
      expect(buf.readUInt16LE(22)).toBe(2);      // stereo
      expect(buf.readUInt32LE(24)).toBe(44100);  // sample rate
      expect(buf.readUInt16LE(34)).toBe(16);     // bits per sample
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
