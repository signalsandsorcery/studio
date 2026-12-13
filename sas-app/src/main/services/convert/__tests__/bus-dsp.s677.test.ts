/**
 * @jest-environment node
 *
 * S-677 follow-up: the bus Duck and Motion conversions (convert/bus-dsp.ts) against the core's rules (sas-engine-core
 * builtins.rs `ducker_of` / `motion_of`, facade.rs `qn_to_ticks`, canon.rs `round_param`). The shared vectors in
 * fixtures/bus-dsp-vectors.json are the contract; the guard pins the core sources they were derived from, so a change
 * on the core side fails here until someone re-derives the vectors (and the core can read the same file). Pure.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { duckerFromPush, duckerSlot, leadingDouble, motionFromConfig, motionSlot, parseDuckOnsets, qnToTicks, roundParam } from '../bus-dsp';

interface Vectors {
  coreRev: string;
  ducker: Array<{ name: string; params: Record<string, unknown>; expect: Record<string, unknown> }>;
  motion: Array<{ name: string; params: Record<string, unknown>; expect: Record<string, unknown> }>;
}

const VECTORS = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'bus-dsp-vectors.json'), 'utf8')) as Vectors;

/** motion_of's defaults for the absent push params (MotionConfigJson.h). */
function motionPush(p: Record<string, unknown>): Parameters<typeof motionFromConfig>[0] {
  const n = (k: string, d: number): number => (typeof p[k] === 'number' ? (p[k] as number) : d);
  const s = (k: string, d: string): string => (typeof p[k] === 'string' ? (p[k] as string) : d);
  return {
    amount: n('amount', 0), target: s('target', 'filter'), mode: s('mode', 'lfo'), filter: s('filter', 'lp'), shape: s('shape', 'sine'),
    rateQn: n('rateQn', 1), patternQn: Array.isArray(p.patternQn) ? (p.patternQn as number[]) : [], phase01: n('phase01', 0), baseHz: n('baseHz', 18000),
    depthOct: n('depthOct', 4), resonance01: n('resonance01', 0.35), sweepFromHz: n('sweepFromHz', 200), sweepToHz: n('sweepToHz', 16000), sweepCurve: s('sweepCurve', 'lin'),
  };
}

describe('the shared vectors (TS side of builtins.rs)', () => {
  it.each(VECTORS.ducker.map((v) => [v.name, v] as const))('ducker: %s', (_n, v) => {
    expect(duckerFromPush(v.params as Parameters<typeof duckerFromPush>[0])).toEqual(v.expect);
  });
  it.each(VECTORS.motion.map((v) => [v.name, v] as const))('motion: %s', (_n, v) => {
    expect(motionFromConfig(motionPush(v.params))).toEqual(v.expect);
  });
});

/** The core sources the vectors mirror, at VECTORS.coreRev (sha-256 of the file, or of the one function's text). */
const CORE = path.join(os.userInfo().homedir, 'sas-lab', 'sas-engine-core');
const PINS: Array<{ file: string; fn?: string; sha: string }> = [
  { file: 'crates/core/src/builtins.rs', sha: '31daa38788b006f2b87299c357a61c204514ebae282365e874399875b4bbc05f' },
  { file: 'crates/core/src/facade.rs', fn: 'pub fn qn_to_ticks', sha: '32b90af1967cc891c9e4fe99a124188ae4d50f7dd60b901ba401379e3fe91872' },
  { file: 'crates/package/src/canon.rs', fn: 'pub fn round_param', sha: 'f3b8f07b538d2ceaec5f3d7e0ef8b42b7dbcaa8da3e3e1b1539a7646b5925e80' },
];

function fnText(src: string, head: string): string {
  const lines = src.split('\n');
  const i = lines.findIndex((l) => l.startsWith(head));
  if (i < 0) return '';
  const j = lines.findIndex((l, k) => k > i && l === '}');
  return `${lines.slice(i, j + 1).join('\n')}\n`;
}

describe('the guard: the core sources the vectors were derived from', () => {
  (fs.existsSync(path.join(CORE, '.git')) ? it : it.skip)(`are unchanged at ${VECTORS.coreRev.slice(0, 8)} (re-derive the vectors when they move)`, () => {
    for (const p of PINS) {
      const src = execFileSync('git', ['-C', CORE, 'show', `${VECTORS.coreRev}:${p.file}`]).toString('utf8');
      const text = p.fn ? fnText(src, p.fn) : src;
      expect([p.file, createHash('sha256').update(text).digest('hex')]).toEqual([p.file, p.sha]);
    }
  });
});

describe('the Edit attributes (DuckerPlugin / MotionFilterPlugin state)', () => {
  it('qnToTicks and roundParam mirror facade.rs / canon.rs', () => {
    expect([qnToTicks(1), qnToTicks(0), qnToTicks(-1), qnToTicks(Number.NaN), qnToTicks(1e9)]).toEqual([48000, 0, 0, 0, 4294967295]);
    expect([roundParam(0.1234564), roundParam(-0.0000001), roundParam(Number.POSITIVE_INFINITY)]).toEqual([0.123456, 0, Number.POSITIVE_INFINITY]);
    expect([leadingDouble(' 2.5x'), leadingDouble('abc'), leadingDouble('-1e2'), leadingDouble('')]).toEqual([2.5, 0, -100, 0]);
  });

  it('duckOnsetsQn: "qn" (velocity 1) or "qn:vel", empty tokens skipped, negatives dropped, a velocity clamped', () => {
    expect(parseDuckOnsets('1:0.5, 0 ,-0.5,2,, 3:1.7 ,4:-1')).toEqual([
      { qn: 1, vel: 0.5 },
      { qn: 0, vel: 1 },
      { qn: 2, vel: 1 },
      { qn: 3, vel: 1 },
      { qn: 4, vel: 0 },
    ]);
    expect(parseDuckOnsets('')).toEqual([]);
  });

  it('a sasDucker as the literal slot (sorted, ties by velocity, all-1 is [], clamps, unknown preset, disabled)', () => {
    const a = duckerSlot({ type: 'sasDucker', amount: '0.75', duckPreset: 'hard', duckOnsetsQn: '1:0.9,1:0.2,0', duckLengthQn: '0.5' }, 's1', true);
    expect(a.slot).toEqual({ type: 'ducker', id: 's1', enabled: true, amount: 0.75, preset: 'hard', onsetsTicks: [0, 48000, 48000], onsetVelocities: [1, 0.2, 0.9], duckLengthTicks: 24000 });
    const b = duckerSlot({ type: 'sasDucker', amount: '1.5', duckPreset: 'weird', duckOnsetsQn: '0,1,2' }, 's2', false);
    expect(b.slot).toEqual({ type: 'ducker', id: 's2', enabled: false, amount: 1, preset: 'classic', onsetsTicks: [0, 48000, 96000], onsetVelocities: [], duckLengthTicks: 0 });
    expect(duckerSlot({ type: 'sasDucker' }, 's3', true).slot).toEqual({ type: 'ducker', id: 's3', enabled: true, amount: 0, preset: 'classic', onsetsTicks: [], onsetVelocities: [], duckLengthTicks: 0 });
  });

  it('a sasMotionFilter as the literal slot (the pattern list, clamps, defaults); anchors counted, not carried', () => {
    const m = motionSlot(
      { type: 'sasMotionFilter', amount: '0.8', motionTarget: 'pan', motionShape: 'square', motionRateQn: '0.5', motionPatternQn: '1, 0.5,-2,', motionPhase01: '1.5', motionResonance: '3', motionAnchorsQn: '0,16' },
      'm1',
      true
    );
    expect(m.slot).toEqual({ type: 'motion', id: 'm1', enabled: true, amount: 0.8, target: 'pan', mode: 'lfo', filter: 'lp', shape: 'square', rateTicks: 24000, patternTicks: [48000, 24000], phase: 0.5, baseHz: 18000, depthOct: 4, resonance: 1, sweepFromHz: 200, sweepToHz: 16000, sweepCurve: 'lin' });
    expect(m.anchors).toBe(2);
    expect(motionSlot({ type: 'sasMotionFilter' }, 'm2', true).anchors).toBe(0);
  });
});
