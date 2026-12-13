/**
 * S-010 rhythm (brain-0.20.0) against the contract. sas-app consumes
 * @signalsandsorcery/arranger-contract as a `file:` dependency (S-055; the old
 * hand-kept mirror is retired), loading its BUILT dist — a gitignored artifact
 * rebuilt with `npm run build` in sas-arranger/packages/contract. So:
 *  - the dist the app loads must match the contract SOURCE (a stale-dist
 *    guard: these read the sibling repo's sources as text);
 *  - the rf version this desktop measures must be one the contract reads;
 *  - the push emits exactly the bundle/0 `stems[].rhythm` shape the
 *    rhythm-cycle golden manifest carries.
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  RHYTHM_FEATURE_KEYS,
  RHYTHM_FEATURE_VERSIONS,
  arrangedRole,
  isRhythmFeatures,
  type ArrangementContract,
  type RhythmStamp,
  type RhythmClass,
} from '@signalsandsorcery/arranger-contract';
import { canonicalJson, manifestRhythm } from '../manifest-builder';
import { RHYTHM_FEATURE_VERSION, sampleStemRoleFamily } from '../stem-rhythm';

const ARRANGER = path.resolve(__dirname, '../../../../../../sas-arranger');
const CONTRACT_SRC = path.join(ARRANGER, 'packages/contract/src');
const FIXTURE_DIR = path.join(ARRANGER, 'packages/contract/fixtures/rhythm-cycle');

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

function quotedStrings(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/g)].map((m: RegExpMatchArray): string => m[1]);
}

function capture(text: string, pattern: RegExp): string {
  const match = pattern.exec(text);
  if (!match) throw new Error(`pattern not found in contract source: ${pattern}`);
  return match[1];
}

/** Every class the package's union admits (a missing/extra member fails to compile). */
const CONTRACT_CLASSES: Record<RhythmClass, true> = {
  foundation: true,
  groove_top: true,
  perc_texture: true,
  fx_accent: true,
};

/** A fully-populated stamp: the compiler holds the package type to exactly these fields. */
const FULL_STAMP: Required<RhythmStamp> = {
  class: 'groove_top',
  strength: 0.653,
  kick: false,
  v: 'rf-1',
  role: 'hats',
};

describe('the contract build sas-app loads ↔ the contract source (rhythm)', () => {
  const rhythmSrc = read(path.join(CONTRACT_SRC, 'rhythm.ts'));
  const typesSrc = read(path.join(CONTRACT_SRC, 'types.ts'));

  it('RHYTHM_FEATURE_KEYS match in order', () => {
    const keys = quotedStrings(capture(rhythmSrc, /RHYTHM_FEATURE_KEYS = \[([\s\S]*?)\] as const/));
    expect([...RHYTHM_FEATURE_KEYS]).toEqual(keys);
  });

  it('feature versions match, and this desktop measures a known one', () => {
    const versions = quotedStrings(
      capture(rhythmSrc, /RHYTHM_FEATURE_VERSIONS: readonly string\[\] = \[([^\]]*)\]/)
    );
    expect([...RHYTHM_FEATURE_VERSIONS]).toEqual(versions);
    expect(versions).toContain(RHYTHM_FEATURE_VERSION);
  });

  it('RhythmClass members match', () => {
    const classes = quotedStrings(capture(rhythmSrc, /export type RhythmClass =([^;]+);/));
    expect(Object.keys(CONTRACT_CLASSES).sort()).toEqual([...classes].sort());
  });

  it('RhythmStamp fields match RhythmStamp', () => {
    const body = capture(rhythmSrc, /export interface RhythmStamp \{([\s\S]*?)\n\}/)
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const fields = [...body.matchAll(/^\s*([a-z_]+)\??:/gm)].map((m: RegExpMatchArray): string => m[1]);
    expect(Object.keys(FULL_STAMP).sort()).toEqual([...fields].sort());
  });

  it('StemRef carries `rhythm?: RhythmStamp | null` and the brain reads the arranged role as rhythm?.role ?? role', () => {
    expect(typesSrc).toMatch(/rhythm\?: RhythmStamp \| null;/);
    const brain = read(path.join(ARRANGER, 'packages/generator/src/rhythm.ts'));
    expect(brain).toMatch(/return ref\.rhythm\?\.role \?\? ref\.role \?\? null;/);
    expect(arrangedRole({ role: 'drums', rhythm: FULL_STAMP })).toBe('hats');
    expect(arrangedRole({ role: 'kick', rhythm: { class: 'foundation', strength: 0.95, kick: true, v: 'rf-1' } }))
      .toBe('kick');
    expect(arrangedRole({ role: null })).toBeNull();
  });
});

describe('rhythm-cycle golden ↔ what the desktop push emits', () => {
  interface FixtureStem {
    track_id: string;
    role: string | null;
    family: string | null;
    rhythm?: unknown;
  }
  const manifest = JSON.parse(read(path.join(FIXTURE_DIR, 'manifest.json'))) as {
    scenes: Array<{ stems: FixtureStem[] }>;
  };
  const stems = manifest.scenes.flatMap((s): FixtureStem[] => s.stems);

  it('every rhythm record is a complete rf-1 record the push would send byte for byte', () => {
    const measured = stems.filter((s: FixtureStem): boolean => s.rhythm !== undefined);
    expect(measured.length).toBeGreaterThanOrEqual(5);
    for (const stem of measured) {
      expect(isRhythmFeatures(stem.rhythm)).toBe(true);
      if (!isRhythmFeatures(stem.rhythm)) continue;
      expect(canonicalJson(manifestRhythm(stem.rhythm))).toBe(canonicalJson(stem.rhythm));
    }
    // Harmonic stems are never measured.
    for (const stem of stems.filter((s: FixtureStem): boolean => s.family === 'harmonic')) {
      expect({ track: stem.track_id, rhythm: stem.rhythm }).toEqual({ track: stem.track_id, rhythm: undefined });
    }
  });

  it('sample-category roles map to the families the fixture pushes', () => {
    const categories = new Set(['drums', 'perc', 'fx', 'bass', 'synth', 'keys', 'guitar', 'vocal']);
    const sampleLike = stems.filter((s: FixtureStem): boolean => s.role !== null && categories.has(s.role));
    expect(sampleLike.length).toBeGreaterThan(0);
    for (const stem of sampleLike) {
      expect(sampleStemRoleFamily({ category: stem.role, original_path: null, filename: null })).toEqual({
        role: stem.role,
        family: stem.family,
      });
    }
  });

  it("every contract stamp fits the package's RhythmStamp", () => {
    const contract = JSON.parse(read(path.join(FIXTURE_DIR, 'contract.json'))) as ArrangementContract;
    const stamps = Object.values(contract.stem_refs)
      .map((s): RhythmStamp | null | undefined => s.rhythm)
      .filter((s): s is RhythmStamp => !!s);
    expect(stamps.length).toBeGreaterThan(0);
    for (const stamp of stamps) {
      expect(Object.keys(stamp).every((k: string): boolean => k in FULL_STAMP)).toBe(true);
      expect(stamp.class in CONTRACT_CLASSES).toBe(true);
      expect(stamp.strength).toBeGreaterThanOrEqual(0);
      expect(stamp.strength).toBeLessThanOrEqual(1);
      expect(typeof stamp.kick).toBe('boolean');
      expect(RHYTHM_FEATURE_VERSIONS).toContain(stamp.v);
    }
  });
});
