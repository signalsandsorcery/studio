/**
 * Rhythm roles (brain-0.20.0, S-010) — the classifier, the cli fold and the
 * handles. The matrix/procedural rules live in rhythm-matrix / rhythm-blocks.
 */
import { RHYTHM_VECTORS, type RhythmFeatures } from '@signalsandsorcery/arranger-contract';
import { describe, expect, it } from 'vitest';

import { assignLayerHandles } from '../labels';
import { profileScene } from '../profile';
import {
  classifyRhythm,
  foldRhythm,
  isGenericRhythmRole,
  isRestLabel,
  isRhythmCandidate,
  pushedRole,
  rhythmStampsByRef,
  stripRhythm,
} from '../rhythm';
import { ACCENT, FOUNDATION, PERC, plainManifest, rhythmManifest, stem, TOP, vector } from './rhythm-helpers';

describe('classifyRhythm', () => {
  it.each(RHYTHM_VECTORS.map((v) => [v.name, v.expected, v.features] as const))(
    '%s → %s',
    (_name, expected, features) => {
      expect(classifyRhythm(features).class).toBe(expected);
    }
  );

  it('caps strength per class — a top never outranks a solid beat', () => {
    for (const v of RHYTHM_VECTORS) {
      const s = classifyRhythm(v.features);
      expect(s.strength).toBeGreaterThanOrEqual(0);
      const cap = { foundation: 1, groove_top: 0.7, perc_texture: 0.5, fx_accent: 0.5 }[s.class];
      expect(s.strength).toBeLessThanOrEqual(cap);
    }
    const beat = classifyRhythm(vector(FOUNDATION)).strength;
    const top = classifyRhythm(vector(TOP)).strength;
    expect(beat).toBeGreaterThan(top);
  });

  it('flags the kick from low end on the downbeats', () => {
    expect(classifyRhythm(vector(FOUNDATION)).kick).toBe(true);
    expect(classifyRhythm(vector(TOP)).kick).toBe(false);
    expect(classifyRhythm(vector(ACCENT)).kick).toBe(false);
  });

  it('is deterministic and carries the feature version', () => {
    const f = vector(PERC);
    expect(classifyRhythm(f)).toEqual(classifyRhythm({ ...f }));
    expect(classifyRhythm(f).v).toBe('rf-1');
    expect(classifyRhythm(f)).not.toHaveProperty('role');
  });

  it('boundary: concentration exactly at the accent threshold is an accent', () => {
    const f: RhythmFeatures = { ...vector(FOUNDATION), concentration: 0.55 };
    expect(classifyRhythm(f).class).toBe('fx_accent');
  });
});

describe('candidates + generic roles', () => {
  it('classifies only measured, known non-pitched stems', () => {
    const f = vector(FOUNDATION);
    expect(isRhythmCandidate(stem('a', { role: null, family: 'neutral', rhythm: f }))).toBe(true);
    expect(isRhythmCandidate(stem('b', { role: 'kick', family: null, rhythm: f }))).toBe(true);
    expect(isRhythmCandidate(stem('c', { role: 'drums', family: null, rhythm: f }))).toBe(true);
    // Unknown family and no drum role: the tonal guard is diagnostic only.
    expect(isRhythmCandidate(stem('d', { role: null, family: null, rhythm: f }))).toBe(false);
    expect(isRhythmCandidate(stem('e', { role: 'loops', family: null, rhythm: f }))).toBe(false);
    // Pitched material never, whatever the numbers say.
    expect(isRhythmCandidate(stem('f', { role: 'bass', family: 'harmonic', rhythm: f }))).toBe(false);
    expect(isRhythmCandidate(stem('g', { role: 'bass', family: null, rhythm: f }))).toBe(false);
    // Fills keep their semantics; unmeasured / unknown-version stems are ignored.
    expect(isRhythmCandidate(stem('h', { role: 'snare', family: 'neutral', rhythm: f, layerKind: 'fill' }))).toBe(false);
    expect(isRhythmCandidate(stem('i', { role: 'drums', family: 'neutral' }))).toBe(false);
    expect(isRhythmCandidate(stem('j', { role: 'drums', family: 'neutral', rhythm: { ...f, v: 'rf-9' } }))).toBe(false);
  });

  it('treats no role / drums / perc / fx / loop as generic, kit pieces as specific', () => {
    for (const role of [null, '', 'drums', 'Drum', 'perc', 'percussion', 'fx', 'loop', 'loops']) {
      expect(isGenericRhythmRole(role)).toBe(true);
    }
    for (const role of ['kick', 'snare-standard', 'hat-closed', 'tom', 'shaker', 'cymbal-ride']) {
      expect(isGenericRhythmRole(role)).toBe(false);
    }
  });
});

describe('foldRhythm (the cli fold)', () => {
  it('returns the input untouched when nothing is measured (byte identity)', () => {
    const m = plainManifest();
    expect(foldRhythm(m)).toBe(m);
  });

  it('stamps candidates, arranges generic roles, keeps the pushed role aside', () => {
    const input = rhythmManifest();
    const snapshot = structuredClone(input);
    const folded = foldRhythm(input);
    expect(input).toEqual(snapshot); // input untouched
    const [beat, accent, bass] = folded.scenes[0].stems;
    const [kick, top, perc] = folded.scenes[1].stems;
    expect(beat.rhythm_stamp).toMatchObject({ class: 'foundation', role: 'drums', kick: true });
    expect(beat.role).toBe('drums');
    expect(pushedRole(beat)).toBe('drums');
    expect(accent.rhythm_stamp).toMatchObject({ class: 'fx_accent', role: 'fx' });
    expect(bass.rhythm_stamp).toBeUndefined();
    // Kit piece: stamped, role authoritative.
    expect(kick.rhythm_stamp).toMatchObject({ class: 'foundation', kick: true });
    expect(kick.rhythm_stamp).not.toHaveProperty('role');
    expect(kick.role).toBe('kick');
    expect(pushedRole(kick)).toBe('kick');
    // No pushed role: arranged as hats, the pushed null is kept.
    expect(top.role).toBe('hats');
    expect(top.rhythm_stamp).toMatchObject({ class: 'groove_top', role: 'hats' });
    expect(pushedRole(top)).toBeNull();
    expect(perc.rhythm_stamp).toMatchObject({ class: 'perc_texture', role: 'perc' });
    expect([...rhythmStampsByRef(folded).keys()]).toEqual([
      's_sc_a_0', 's_sc_a_1', 's_sc_b_0', 's_sc_b_1', 's_sc_b_2',
    ]);
  });

  it('stripRhythm (kill switch) drops the features so the fold is a no-op', () => {
    const stripped = stripRhythm(rhythmManifest());
    expect(stripped).toEqual(plainManifest());
    expect(foldRhythm(stripped)).toBe(stripped);
  });
});

describe('handles + profile', () => {
  it('names generic loops for their job, kit pieces and harmonic layers as before', () => {
    const handles = [...assignLayerHandles(foldRhythm(rhythmManifest())).values()];
    expect(handles).toEqual(['beat1', 'fx1', 'bass1', 'pad1', 'kick1', 'top1', 'perc1', 'chord1']);
    // Unmeasured: the pre-0.20 names.
    expect([...assignLayerHandles(plainManifest()).values()]).toEqual([
      'drum1', 'fx1', 'bass1', 'pad1', 'kick1', 'layer1', 'perc1', 'chord1',
    ]);
  });

  it('a foundation loop is the scene kick; an accent is out of energy like a fill', () => {
    const folded = foldRhythm(rhythmManifest());
    const a = profileScene(folded.scenes[0]);
    expect(a.hasKick).toBe(true);
    expect([...a.stemsByBucket.values()].flat().map((s) => s.name)).not.toContain('accent');
    const plain = profileScene(plainManifest().scenes[0]);
    expect(plain.hasKick).toBe(true); // role 'drums' already read as a kick family pre-0.20
  });
});

describe('isRestLabel', () => {
  it.each([
    ['intro', true], ['breakdown', true], ['break', true], ['bridge', true],
    ['interlude', true], ['outro', true], ['outro fade', true], ['intro 2', true],
    ['verse', false], ['build', false], ['drop', false], ['groove', false],
    ['breakbeat', false], ['pre-drop', false],
  ])('%s → %s', (label, rest) => {
    expect(isRestLabel(label)).toBe(rest);
  });
});
