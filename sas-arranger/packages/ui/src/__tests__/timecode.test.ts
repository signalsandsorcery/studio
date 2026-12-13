/**
 * Time on the timeline (S-169): the clock maths and strings behind the
 * section labels and the ruler readouts — one tempo, each section's own meter.
 */
import { describe, expect, it } from 'vitest';

import { applyOps } from '@signalsandsorcery/arranger-contract';

import { buildTimelineModel } from '../editor/model';
import { barBeatAt, formatClock, secondsAtBeat, sectionTimeRange, timeReadout } from '../editor/timecode';
import { CATALOG, seeded, V } from './fixtures';

describe('the clock', () => {
  it('m:ss, h:mm:ss past an hour, tenths when asked; rounding carries (59.96 s → 1:00)', () => {
    expect([0, 29.4, 30, 59.96, 61, 3599.6, 3600, 3725].map((s) => formatClock(s))).toEqual(['0:00', '0:29', '0:30', '1:00', '1:01', '1:00:00', '1:00:00', '1:02:05']);
    expect([0, 42.64, 59.96, 3661.25].map((s) => formatClock(s, { tenths: true }))).toEqual(['0:00.0', '0:42.6', '1:00.0', '1:01:01.3']);
    expect(secondsAtBeat(60, 120)).toBe(30);
  });
});

describe('sections and the ruler, meters included', () => {
  // verse (4 bars 4/4 = 16 qn) · chorus (8 bars 4/4 = 32 qn) · bridge (4 bars 3/4 = 12 qn), at 120 bpm.
  const model = buildTimelineModel(seeded(), CATALOG);

  it('each section reads its start–end; one ends where the next begins', () => {
    expect(model.instances.map((i) => `${i.handle} ${sectionTimeRange(i, 120)}`)).toEqual(['A1 0:00–0:08', 'B1 0:08–0:24', 'C1 0:24–0:30']);
  });

  it('bar.beat in each section’s own meter, and the readout', () => {
    expect([0, 3, 16, 17.5, 48, 50, 59.9, 60].map((b) => barBeatAt(model, b))).toEqual(['1.1', '1.4', '5.1', '5.2', '13.1', '13.3', '16.3', null]);
    expect(timeReadout(model, 50, 120)).toBe('13.3 · 0:25.0');
    expect(timeReadout(model, 61, 120)).toBe('0:30.5'); // past the end: just the clock
  });

  it('6/8: beats are eighths', () => {
    const doc = applyOps(seeded(['sc_c']), [{ op: 'set_variant_length', variantId: V('arr:v1'), lengthBars: 2 }], { catalog: CATALOG }).doc!;
    const sixEight = { ...CATALOG, scenes: CATALOG.scenes.map((s) => (s.id === 'sc_c' ? { ...s, meter: '6/8' } : s)) };
    const m = buildTimelineModel(doc, sixEight);
    expect([0, 0.5, 2.5, 3].map((b) => barBeatAt(m, b))).toEqual(['1.1', '1.2', '1.6', '2.1']);
  });
});
