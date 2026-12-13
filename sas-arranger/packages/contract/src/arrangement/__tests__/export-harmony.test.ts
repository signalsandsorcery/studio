/**
 * The score's harmony (exportVersion 1.5.0): each section's scene chord plan read through its loop as its
 * home layers play it (anchored at the section's downbeat, wrapping), the pickup reading the first section's loop
 * backwards, gaps and plan-less scenes explicit as unknown, the song's key map and key status, the tuning, and a
 * harmonyHash that is apart from scoreHash.
 */
import { describe, expect, it } from 'vitest';

import { exportHarmonyPayload, exportScore, exportScorePayload, type ExportScoreV1, type ScoreSceneHarmonyInput } from '../../exportScore';
import { jsRound } from '../../time';
import { applyOps } from '../apply';
import { canonicalJson } from '../canonical';
import { lowerLiteral } from '../lower';
import { seedOps } from '../seed';
import { asArrangementId, asSceneId, asVariantId, type ArrangementDoc, type Op } from '../types';
import { sha256 } from './helpers';
import { CATALOG } from './scenarios';

function docOf(scenes: string[], edits: Op[] = []): ArrangementDoc {
  const seeded = applyOps(null, seedOps(CATALOG, scenes.map(asSceneId), { arrangementId: asArrangementId('arr-h'), projectId: 'p', name: 'h' }), { catalog: CATALOG });
  const result = applyOps(seeded.doc, edits, { catalog: CATALOG });
  if (result.dropped.length > 0 || !result.doc) throw new Error(JSON.stringify(result.dropped));
  return result.doc;
}
const scoreOf = (doc: ArrangementDoc, scenes?: Record<string, ScoreSceneHarmonyInput>): ExportScoreV1 =>
  exportScore({ lowered: lowerLiteral(doc, CATALOG), catalog: CATALOG, bpm: 120, sampleRate: 48000, scenes });
const FPQ = (48000 * 60) / 120;

/** sc_a (4 bars of 4/4): C for two bars, Am for two. sc_b (8 bars): F, then G7, and its last two bars have no plan. */
const PLANS: Record<string, ScoreSceneHarmonyInput> = {
  sc_a: {
    key: { tonic: 'C', mode: 'major' },
    chords: [
      { startQn: 0, endQn: 4, root: 'C', quality: 'maj', symbol: 'C', pitchClasses: [0, 4, 7] },
      { startQn: 4, endQn: 8, root: 'C', quality: 'maj', symbol: 'C', pitchClasses: [0, 4, 7] },
      { startQn: 8, endQn: 16, root: 'A', quality: 'min', symbol: 'Am', pitchClasses: [9, 0, 4] },
    ],
  },
  sc_b: {
    key: { tonic: 'C', mode: 'Major' },
    chords: [
      { startQn: 0, endQn: 16, root: 'F', quality: 'maj', symbol: 'F', pitchClasses: [5, 9, 0] },
      { startQn: 16, endQn: 24, root: 'G', quality: '7', symbol: 'G7', pitchClasses: [7, 11, 2, 5] },
    ],
  },
};
const brief = (s: ExportScoreV1) => s.harmony!.chords.map((c) => [c.section, c.bar, c.beat, c.endBeat, c.symbol]);

describe("the score's harmony (1.5.0)", () => {
  it('chord events per section, in song beats and frames; repeated slots merge; a gap in the plan and a scene without one are unknown', () => {
    const doc = docOf(['sc_a', 'sc_b', 'sc_c']);
    const score = scoreOf(doc, PLANS);
    const [a, b, c] = score.sections.map((s) => s.instanceId);
    expect(brief(score)).toEqual([
      [a, 1, 0, 8, 'C'],
      [a, 3, 8, 16, 'Am'],
      [b, 5, 16, 32, 'F'],
      [b, 9, 32, 40, 'G7'],
      [b, 11, 40, 48, null],
      [c, 13, 48, 60, null],
    ]);
    const chords = score.harmony!.chords;
    expect(chords[1]).toEqual({ section: a, bar: 3, beat: 8, endBeat: 16, startFrame: jsRound(8 * FPQ), endFrame: jsRound(16 * FPQ), symbol: 'Am', root: 'A', quality: 'min', bass: null, pitchClasses: [9, 0, 4] });
    expect(chords[4]).toMatchObject({ symbol: null, root: null, quality: null, bass: null, pitchClasses: null });
    // They partition the song: frame 0 to the last bar's end, no gaps, no overlaps.
    expect(chords[0].startFrame).toBe(0);
    for (let k = 1; k < chords.length; k++) expect(chords[k].startFrame).toBe(chords[k - 1].endFrame);
    const last = score.bars[score.bars.length - 1];
    expect(chords[chords.length - 1].endFrame).toBe(last.startFrame + last.lengthFrames);
  });

  it('a section longer than its loop repeats the plan; the pickup plays the last bars of the first section\'s plan', () => {
    const longer = docOf(['sc_a'], [{ op: 'set_variant_length', variantId: asVariantId('arr-h:v1'), lengthBars: 6 }]);
    expect(brief(scoreOf(longer, PLANS)).map((r) => r.slice(1))).toEqual([
      [1, 0, 8, 'C'],
      [3, 8, 16, 'Am'],
      [5, 16, 24, 'C'],
    ]);
    const lead = docOf(['sc_a', 'sc_b'], [{ op: 'set_pickup_bars', pickupBars: 2 }]);
    const score = scoreOf(lead, PLANS);
    expect(brief(score).slice(0, 3)).toEqual([
      ['pickup', -1, 0, 8, 'Am'],
      [score.sections[0].instanceId, 1, 8, 16, 'C'],
      [score.sections[0].instanceId, 3, 16, 24, 'Am'],
    ]);
    expect(score.harmony!.keyMap).toEqual([{ bar: -1, beat: 0, frame: 0, key: { tonic: 'C', mode: 'major' } }]);
  });

  it('key status: single, partial (a section without a key), changes; the key map follows the sections; the mode is lower-cased', () => {
    const doc = docOf(['sc_a', 'sc_b', 'sc_c']);
    const single = scoreOf(doc, { sc_a: PLANS.sc_a, sc_b: PLANS.sc_b, sc_c: { key: { tonic: 'C', mode: 'major' } } }).harmony!;
    expect([single.keyStatus, single.key, single.keyMap.length]).toEqual(['single', { tonic: 'C', mode: 'major' }, 1]);

    const partial = scoreOf(doc, PLANS).harmony!;
    expect([partial.keyStatus, partial.key]).toEqual(['partial', { tonic: 'C', mode: 'major' }]);
    expect(partial.keyMap).toEqual([
      { bar: 1, beat: 0, frame: 0, key: { tonic: 'C', mode: 'major' } },
      { bar: 13, beat: 48, frame: jsRound(48 * FPQ), key: null },
    ]);

    const changes = scoreOf(doc, { ...PLANS, sc_b: { ...PLANS.sc_b, key: { tonic: 'G', mode: 'major' } }, sc_c: { key: { tonic: ' ', mode: 'major' } } }).harmony!;
    expect([changes.keyStatus, changes.key]).toEqual(['changes', null]);
    expect(changes.keyMap.map((k) => [k.bar, k.key?.tonic ?? null])).toEqual([
      [1, 'C'],
      [5, 'G'],
      [13, null],
    ]);

    const none = scoreOf(doc, {}).harmony!;
    expect([none.keyStatus, none.key, none.keyMap.length, none.chords.map((c) => c.symbol)]).toEqual(['unknown', null, 1, [null, null, null]]);
    expect(none.tuning).toEqual({ a4Hz: 440, status: 'assumed' });
  });

  it('bad plan entries are skipped; the symbol defaults to root + quality; pitch classes outside 0–11 are dropped', () => {
    const doc = docOf(['sc_a']);
    const score = scoreOf(doc, {
      sc_a: {
        chords: [
          { startQn: 0, endQn: 8, root: 'D', quality: 'min7', pitchClasses: [2, 5, 9, 12] },
          { startQn: 8, endQn: 8, root: 'E', quality: 'min' },
          { startQn: 8, endQn: 16, root: '  ', quality: 'min' },
          { startQn: Number.NaN, endQn: 12, root: 'F', quality: 'maj' },
          { startQn: 12, endQn: 40, root: 'G', quality: 'sus4', bass: 'B' },
        ],
      },
    });
    expect(score.harmony!.chords.map((c) => [c.beat, c.endBeat, c.symbol, c.bass, c.pitchClasses])).toEqual([
      [0, 8, 'Dmin7', null, null],
      [8, 12, null, null, null],
      [12, 16, 'Gsus4', 'B', null],
    ]);
  });

  it('no scene input: no harmony (a 1.4-shaped score); harmonyHash is its own, and scoreHash ignores the harmony', () => {
    const doc = docOf(['sc_a', 'sc_b']);
    const plain = scoreOf(doc);
    expect('harmony' in plain).toBe(false);
    expect(exportHarmonyPayload(plain)).toBeNull();
    const withPlans = scoreOf(doc, PLANS);
    const scoreHash = (s: ExportScoreV1) => sha256(canonicalJson(exportScorePayload(s, 'timing')));
    expect(scoreHash(withPlans)).toBe(scoreHash(plain));
    const harmonyHash = (s: ExportScoreV1) => sha256(canonicalJson(exportHarmonyPayload(s)));
    const edited = scoreOf(doc, { ...PLANS, sc_a: { ...PLANS.sc_a, chords: [{ startQn: 0, endQn: 16, root: 'C', quality: 'maj' }] } });
    expect(harmonyHash(edited)).not.toBe(harmonyHash(withPlans));
    expect(harmonyHash(scoreOf(doc, PLANS))).toBe(harmonyHash(withPlans));
  });
});
