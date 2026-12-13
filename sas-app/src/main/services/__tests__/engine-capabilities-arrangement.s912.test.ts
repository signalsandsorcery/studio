/**
 * @jest-environment node
 *
 * S-912: the `arrangement` capability flag follows the core's document methods (ADR 0008 D3), not the C++ plan's
 * `arrangement.build` / `arrangement.patch`, which every core drops by design. The served lists below are the
 * arrangement rows of `sas-core --list-methods` (implemented) on the cores of 2026-11-14 (cc8c5268) and 2026-11-25
 * (0a4d26b7): the same on both.
 */
import { describe, it, expect } from '@jest/globals';

import { capabilitiesFromMethods, CAPABILITY_METHODS } from '../engine-capabilities';

const CORE_ARRANGEMENT_SERVED = [
  'arrangement.applyOps',
  'arrangement.getBusFxState',
  'arrangement.getDoc',
  'arrangement.getPosition',
  'arrangement.getState',
  'arrangement.hideBusFxEditor',
  'arrangement.play',
  'arrangement.redo',
  'arrangement.renderCancel',
  'arrangement.renderStart',
  'arrangement.renderStatus',
  'arrangement.setHearWithout',
  'arrangement.setLevelStreaming',
  'arrangement.setLoopRange',
  'arrangement.setPosition',
  'arrangement.setRenderLock',
  'arrangement.showBusFxEditor',
  'arrangement.stop',
  'arrangement.syncAck',
  'arrangement.syncPending',
  'arrangement.undo',
];

describe('S-912: the arrangement capability on the core', () => {
  it('is on for a core that serves the document methods without build/patch (the boot log no longer says "off: arrangement")', () => {
    const caps = capabilitiesFromMethods({ methods: CORE_ARRANGEMENT_SERVED, early: [] });
    expect(caps?.flags.arrangement).toBe(true);
  });

  it('names no method ADR 0008 D3 dropped', () => {
    expect(CAPABILITY_METHODS.arrangement).not.toEqual(expect.arrayContaining(['arrangement.build']));
    expect(CAPABILITY_METHODS.arrangement).not.toEqual(expect.arrayContaining(['arrangement.patch']));
  });

  it('is off when the document read is missing or early', () => {
    const without = CORE_ARRANGEMENT_SERVED.filter((m) => m !== 'arrangement.getDoc');
    expect(capabilitiesFromMethods({ methods: without, early: [] })?.flags.arrangement).toBe(false);
    expect(capabilitiesFromMethods({ methods: CORE_ARRANGEMENT_SERVED, early: ['arrangement.getDoc'] })?.flags.arrangement).toBe(false);
  });
});
