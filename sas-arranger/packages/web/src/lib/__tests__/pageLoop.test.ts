/**
 * The arrangement page's loop (S-177, D-074): on by default over the whole
 * arrangement, which follows the length as edits land; a range the user set
 * is kept (clamped as the timeline shrinks); the player hears it in seconds,
 * and nothing while it's off.
 */
import { describe, expect, it } from 'vitest';

import { DEFAULT_PAGE_LOOP, loopedTime, loopSeconds, pageLoop, timelineLoop } from '../loopRegion';

describe('the page loop', () => {
  it('by default: on, the whole arrangement — and it follows the length', () => {
    expect(timelineLoop(DEFAULT_PAGE_LOOP, 64)).toEqual({ startBeat: 0, endBeat: 64, enabled: true });
    expect(timelineLoop(DEFAULT_PAGE_LOOP, 80)).toEqual({ startBeat: 0, endBeat: 80, enabled: true });
  });

  it('a range the user set is kept; clamped as the timeline shrinks; gone (whole again) once it falls off the end', () => {
    const set = pageLoop({ startBeat: 16, endBeat: 48, enabled: true }, 64);
    expect(set).toEqual({ range: { startBeat: 16, endBeat: 48 }, enabled: true });
    expect(timelineLoop(set, 80)).toEqual({ startBeat: 16, endBeat: 48, enabled: true });
    expect(timelineLoop(set, 40)).toEqual({ startBeat: 16, endBeat: 40, enabled: true });
    expect(timelineLoop(set, 12)).toEqual({ startBeat: 0, endBeat: 12, enabled: true });
  });

  it('the whole arrangement chosen again goes back to following the length; off is kept', () => {
    expect(pageLoop({ startBeat: 0, endBeat: 64, enabled: false }, 64)).toEqual({ range: null, enabled: false });
    expect(timelineLoop({ range: null, enabled: false }, 72)).toEqual({ startBeat: 0, endBeat: 72, enabled: false });
  });

  it('the player hears it in seconds, nothing while off (or empty)', () => {
    expect(loopSeconds({ startBeat: 16, endBeat: 48, enabled: true }, 120)).toEqual({ startSec: 8, endSec: 24 });
    expect(loopSeconds({ startBeat: 16, endBeat: 48, enabled: false }, 120)).toBeNull();
    expect(loopSeconds({ startBeat: 0, endBeat: 0, enabled: true }, 120)).toBeNull();
    const loop = loopSeconds({ startBeat: 0, endBeat: 64, enabled: true }, 120);
    expect([loopedTime(31.9, loop), loopedTime(32, loop)]).toEqual([31.9, 0]);
  });
});
