/**
 * @jest-environment node
 *
 * S-411 — a synthetic drum loop through the REAL pipeline, minus the engine: only the bounce is mocked (it returns a
 * WAV written here). The REAL `extractOnsets` runs the staged `sas-audio-tool` (gated on its presence in resources/,
 * like the loop-fit suites, so a fresh clone without native binaries stays green), then the REAL strength reader and
 * the REAL `finishTrackOnsets`.
 *
 * Loops: 140 bpm (Steve's dubstep, D-210 — "you would probably tap your foot at 70"), kick on 0 and 4, snare on 2 and
 * 6, hats on the eighths. The kick on the downbeat is the case the cyclic copy exists for: the tool alone never sees
 * a file's first frames.
 */
import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import type Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getNativeBinaryArchDir, withExecutableExtension } from '../../../../shared/paths';

const mockBinary = path.resolve(__dirname, '../../../../../resources/audio-tool', getNativeBinaryArchDir(), withExecutableExtension('sas-audio-tool'));
const HAS_BINARY = fs.existsSync(mockBinary);

jest.mock('../../audio-tool-installer', () => ({ AudioToolInstallerService: { getBinaryPath: (): string => mockBinary } }));
jest.mock('../../transition-render-lock', () => ({
  isTransitionRenderInProgress: (): boolean => false,
  yieldBackgroundRender: async (): Promise<boolean> => true,
  describeActiveRender: (): string => '',
  getActiveRenderKind: (): null => null,
}));
jest.mock('../../engine-sample-rate', () => ({ getKnownEngineSampleRate: (): number => 44100 }));

import { extractOnsets } from '../../audio-feature-service';
import type { TrackBounce } from '../../track-bounce';
import { TrackOnsetsCache, readTrackOnsets, type TrackOnsetsEngine } from '../read-track-onsets';
import { createTestDatabase, seedProject, seedSampleTrack, seedScene } from '../../../../test/helpers/create-test-database';
import { makeDrumLoopBars, writePcm16Wav } from './drum-loop-fixture';

// Real subprocess work on a loaded machine: generous, but a hang still fails.
jest.setTimeout(30_000);

const SR = 44100;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s411-pipe-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** One hop of the detector at 44.1 kHz is 11.6 ms: at 140 bpm 0.027 beat. On the grid = within ~2 hops. */
const GRID_TOLERANCE_BEATS = 0.06;

interface Run {
  reading: NonNullable<Awaited<ReturnType<typeof readTrackOnsets>>>;
  expected: { kicks: number[]; snares: number[]; hats: number[] };
  ms: number;
}

async function run(bpm: number, bars: number): Promise<Run> {
  const db: Database.Database = await createTestDatabase();
  try {
    const projectId = seedProject(db, { tempo: bpm }).id;
    const sceneId = seedScene(db, projectId, { length_bars: bars }).id;
    const trackId = seedSampleTrack(db, { project_id: projectId, scene_id: sceneId, engine_track_id: 'eng-loop' }).id;
    const loop = makeDrumLoopBars({ bpm, beats: bars * 4, sampleRate: SR });
    const wav = path.join(tmp, `loop-${bpm}-${bars}.wav`);
    writePcm16Wav(wav, loop.samples, SR, 2);
    const engine: TrackOnsetsEngine = {
      transportGetBPM: async () => ({ ok: true, data: bpm }),
      sceneRenderOnly: async () => ({ ok: false, error: 'mocked bounce' }),
      getSceneList: async () => ({ ok: true, data: [{ id: 'eng-scene', name: sceneId }] }),
    };
    const t0 = Date.now();
    const reading = await readTrackOnsets(trackId, { maxCount: 4096 }, {
      db,
      projectId,
      getEngine: async () => engine,
      tempDir: path.join(tmp, 'temp'),
      bounce: async (): Promise<TrackBounce> => ({ renderedPath: wav, durationSeconds: loop.samples.length / SR, bpm, sampleRate: SR }),
      resolveSceneEngineId: async () => 'eng-scene',
      cache: new TrackOnsetsCache(4),
    });
    const ms = Date.now() - t0;
    if (!reading) throw new Error('no reading');
    return { reading, expected: loop, ms };
  } finally {
    db.close();
  }
}

const describeIfBinary = HAS_BINARY ? describe : describe.skip;

describeIfBinary('readTrackOnsets through the real sas-audio-tool (S-411)', () => {
  it('the binary answers the onset subcommand (else the suite would prove nothing)', async () => {
    const wav = path.join(tmp, 'probe.wav');
    writePcm16Wav(wav, makeDrumLoopBars({ bpm: 140, beats: 8, sampleRate: SR }).samples, SR, 1);
    const r = await extractOnsets(wav);
    expect(r.success).toBe(true);
  });

  let r140: Run;
  beforeAll(async () => {
    if (HAS_BINARY) r140 = await run(140, 2);
  });

  it('140 bpm, 8 beats: every hit found ON the grid (the downbeat kick included), bpm 140, one loop pass', () => {
    const { reading, expected } = r140;
    expect(reading).toMatchObject({ source: 'audio', bpm: 140, sampleRate: SR, truncated: false });
    expect(reading.durationSec).toBeCloseTo((8 * 60) / 140, 9);
    const grid = [...new Set([...expected.kicks, ...expected.snares, ...expected.hats])].sort((a, b) => a - b);
    for (const b of grid) {
      expect({ beat: b, found: reading.onsets.some((o) => Math.abs(o.beat - b) <= GRID_TOLERANCE_BEATS) }).toEqual({ beat: b, found: true });
    }
    for (const o of reading.onsets) {
      expect({ beat: o.beat, onGrid: grid.some((b) => Math.abs(o.beat - b) <= GRID_TOLERANCE_BEATS) }).toEqual({ beat: o.beat, onGrid: true });
    }
  });

  it('140 bpm: the snare outweighs the hats', () => {
    const { reading, expected } = r140;
    const near = (beat: number): number => {
      const hit = reading.onsets.find((o) => Math.abs(o.beat - beat) <= GRID_TOLERANCE_BEATS);
      return hit ? hit.strength : -1;
    };
    const hatOnly = expected.hats.filter((h) => !expected.kicks.includes(h) && !expected.snares.includes(h));
    const loudestHat = Math.max(...hatOnly.map(near));
    for (const s of expected.snares) expect(near(s)).toBeGreaterThan(loudestHat);
    for (const k of expected.kicks) expect(near(k)).toBeGreaterThan(loudestHat);
  });

  it('timing: detection + strength on an 8-bar loop at 140 and at 70 bpm (wall clock, logged)', async () => {
    const fast = await run(140, 8);
    const slow = await run(70, 8);
    for (const x of [fast, slow]) {
      expect(x.reading.onsets.length).toBeGreaterThanOrEqual(x.expected.hats.length);
    }
    // eslint-disable-next-line no-console
    console.log(`[S-411 timing] 8 bars @140: ${fast.ms} ms (${fast.reading.onsets.length} onsets); 8 bars @70: ${slow.ms} ms (${slow.reading.onsets.length} onsets)`);
  });
});

describe('readTrackOnsets pipeline gate', () => {
  it('reports whether the real binary ran', () => {
    // eslint-disable-next-line no-console
    if (!HAS_BINARY) console.log(`[S-411] sas-audio-tool not staged at ${mockBinary}: the real-pipeline cases were skipped`);
    expect(typeof HAS_BINARY).toBe('boolean');
  });
});
