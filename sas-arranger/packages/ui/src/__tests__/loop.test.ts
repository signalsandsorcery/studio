/**
 * The loop range's rules (S-177, D-074): bar lines in each section's own
 * meter, snapping, a marker drag (≥ 1 bar, on the timeline), a drag across the
 * ruler, a section's span, and the marker readout.
 */
import { describe, expect, it } from 'vitest';

import { barLines, loopEdgeReadout, loopedSection, loopFromDrag, moveLoopEdge, sectionLoop, snapToBar } from '../editor/loop';
import { buildTimelineModel } from '../editor/model';
import { CATALOG, seeded } from './fixtures';

// verse (4 bars 4/4 = 16 qn) · chorus (8 bars 4/4 = 32 qn) · bridge (4 bars 3/4 = 12 qn).
const model = buildTimelineModel(seeded(), CATALOG);
const lines = barLines(model);

describe('bar lines and snapping', () => {
  it('every bar line in its section’s meter — 3/4 bars are 3 beats — and the end', () => {
    expect(lines).toEqual([0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 51, 54, 57, 60]);
    expect(barLines(buildTimelineModel({ ...seeded(), instances: {} }, CATALOG))).toEqual([0]);
  });

  it('snaps to the nearest line (ties go earlier)', () => {
    expect([5.9, 6, 6.1, 49.4, 49.5, 49.6, 70, -3].map((b) => snapToBar(lines, b))).toEqual([4, 4, 8, 48, 48, 51, 60, 0]);
  });
});

describe('a marker drag', () => {
  const range = { startBeat: 16, endBeat: 48 };

  it('snaps in the meter it lands in, keeps a bar to the other marker, stays on the timeline', () => {
    expect(moveLoopEdge(lines, range, 'end', 52.4)).toEqual({ startBeat: 16, endBeat: 51 });
    expect(moveLoopEdge(lines, range, 'end', 53)).toEqual({ startBeat: 16, endBeat: 54 });
    expect(moveLoopEdge(lines, range, 'end', 999)).toEqual({ startBeat: 16, endBeat: 60 });
    expect(moveLoopEdge(lines, range, 'end', 2)).toEqual({ startBeat: 16, endBeat: 20 }); // never past the start
    expect(moveLoopEdge(lines, range, 'start', 47)).toEqual({ startBeat: 44, endBeat: 48 }); // never past the end
    expect(moveLoopEdge(lines, range, 'start', -9)).toEqual({ startBeat: 0, endBeat: 48 });
    expect(moveLoopEdge(lines, { startBeat: 48, endBeat: 60 }, 'start', 50)).toEqual({ startBeat: 51, endBeat: 60 });
  });
});

describe('a drag across the ruler', () => {
  it('both ends snap; a short drag takes the bar it moved into; either direction', () => {
    expect(loopFromDrag(lines, 9, 31)).toEqual({ startBeat: 8, endBeat: 32 });
    expect(loopFromDrag(lines, 31, 9)).toEqual({ startBeat: 8, endBeat: 32 });
    expect(loopFromDrag(lines, 17, 17.5)).toEqual({ startBeat: 16, endBeat: 20 });
    expect(loopFromDrag(lines, 17, 16.9)).toEqual({ startBeat: 12, endBeat: 16 });
    expect(loopFromDrag(lines, 0.5, 0.4)).toEqual({ startBeat: 0, endBeat: 4 }); // nothing before 0: the bar after
    expect(loopFromDrag(lines, 49.6, 58)).toEqual({ startBeat: 51, endBeat: 57 });
    expect(loopFromDrag([0], 1, 5)).toBeNull();
  });
});

describe('sections and the readout', () => {
  it('a section’s span; the section a loop matches (only while it’s on)', () => {
    expect(sectionLoop(model.instances[2])).toEqual({ startBeat: 48, endBeat: 60 });
    expect(loopedSection(model, { startBeat: 16, endBeat: 48, enabled: true })?.id).toBe('arr:i2');
    expect(loopedSection(model, { startBeat: 16, endBeat: 48, enabled: false })).toBeUndefined();
    expect(loopedSection(model, { startBeat: 16, endBeat: 44, enabled: true })).toBeUndefined();
  });

  it('bar.beat in that section’s meter (the end reads as the bar after the last), with the clock when there’s a tempo', () => {
    expect([0, 16, 48, 51, 60].map((b) => loopEdgeReadout(model, b))).toEqual(['1.1', '5.1', '13.1', '14.1', '17.1']);
    expect(loopEdgeReadout(model, 51, 120)).toBe('14.1 · 0:25.5');
  });
});
