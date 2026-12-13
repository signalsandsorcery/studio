/**
 * Scene gains on the timeline (S-270): every section of a scene with a gain
 * shows it ("+2.0 dB") and says what it is in its tooltip — a kick match (on
 * its kick, or on overall loudness; stopped by a limit) or a hand-set level.
 * Without scene gains nothing changes (the desktop as before).
 */
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { applyOps, type ArrangementDoc, type Op, type SceneId } from '@signalsandsorcery/arranger-contract';

import { ArrangerTimeline } from '../editor/ArrangerTimeline';
import { CATALOG, seeded } from './fixtures';

const S = (s: string) => s as SceneId;
const withGains = (doc: ArrangementDoc, ops: Op[]): ArrangementDoc => {
  const r = applyOps(doc, ops, { catalog: CATALOG });
  expect(r.dropped).toEqual([]);
  return r.doc!;
};
const badges = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-sas-part="instance"]')].map((el) => {
    const b = el.querySelector('[data-sas-part="scene-gain"]') as HTMLElement | null;
    return b ? [b.textContent, b.title] : null;
  });

describe('scene gain badges', () => {
  it('a kick-matched scene and a hand-set one: each of their sections says so', () => {
    const doc = withGains(seeded(['sc_a', 'sc_b', 'sc_a']), [
      {
        op: 'set_scene_gain',
        sceneId: S('sc_a'),
        gain: { gainDb: 4, source: 'kick-match', match: { basis: 'kick', measuredLufs: -14, targetLufs: -10, confidence: 0.9, headroomDb: 5, inputs: 'h', analysis: 'kp-1', at: 't' } },
      },
      { op: 'set_scene_gain', sceneId: S('sc_b'), gain: { gainDb: -1.5, source: 'manual' } },
    ]);
    const { container } = render(<ArrangerTimeline doc={doc} catalog={CATALOG} zoom={10} />);
    const kick = ['+4.0 dB', 'Kick levels normalized: +4.0 dB — matched on its kick, −14.0 → −10.0 LUFS'];
    expect(badges(container)).toEqual([kick, ['−1.5 dB', 'Scene level −1.5 dB (set by hand)'], kick]);
  });

  it('matched on overall loudness and stopped by a limit: the tooltip says why', () => {
    const doc = withGains(seeded(['sc_c']), [
      {
        op: 'set_scene_gain',
        sceneId: S('sc_c'),
        gain: { gainDb: 6, source: 'kick-match', match: { basis: 'overall', reason: 'no-kick', measuredLufs: -16, targetLufs: -9, confidence: null, headroomDb: 8, capped: 'boost', residualDb: 1, inputs: 'h', analysis: 'kp-1', at: 't' } },
      },
    ]);
    const { container } = render(<ArrangerTimeline doc={doc} catalog={CATALOG} zoom={10} />);
    expect(badges(container)[0]![1]).toBe('Kick levels normalized: +6.0 dB — matched on its overall loudness (no kick), −16.0 → −9.0 LUFS; stopped by the boost limit (1.0 dB under)');
  });

  it('matched on overall loudness (S-321, the default): the tooltip says so, and a cut limit too', () => {
    const doc = withGains(seeded(['sc_a', 'sc_c']), [
      {
        op: 'set_scene_gain',
        sceneId: S('sc_a'),
        gain: { gainDb: 1.5, source: 'kick-match', match: { matchOn: 'overall', basis: 'overall', measuredLufs: -14, targetLufs: -12.5, confidence: null, headroomDb: 4, inputs: 'h', analysis: 'kp-1', at: 't' } },
      },
      {
        op: 'set_scene_gain',
        sceneId: S('sc_c'),
        gain: { gainDb: -12, source: 'kick-match', match: { matchOn: 'overall', basis: 'overall', measuredLufs: 0, targetLufs: -14, confidence: null, headroomDb: 1, capped: 'cut', residualDb: -2, inputs: 'h', analysis: 'kp-1', at: 't' } },
      },
    ]);
    const { container } = render(<ArrangerTimeline doc={doc} catalog={CATALOG} zoom={10} />);
    expect(badges(container)).toEqual([
      ['+1.5 dB', 'Scene levels matched: +1.5 dB — overall loudness −14.0 → −12.5 LUFS'],
      ['−12.0 dB', 'Scene levels matched: −12.0 dB — overall loudness 0.0 → −14.0 LUFS; stopped by the cut limit (2.0 dB over)'],
    ]);
  });

  it('no scene gains: no badge anywhere', () => {
    const { container } = render(<ArrangerTimeline doc={seeded()} catalog={CATALOG} zoom={10} />);
    expect(container.querySelector('[data-sas-part="scene-gain"]')).toBeNull();
  });
});
