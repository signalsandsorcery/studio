/**
 * @jest-environment node
 *
 * Trial 1 r3 (red team follow-up 5): a refused panel-bus knob on a core project says so ONCE per knob per 30 s.
 */
import { describe, expect, it, beforeEach } from '@jest/globals';
import { CORE_UNSUPPORTED_TOAST_INTERVAL_MS, _resetCoreUnsupportedToastsForTests, coreUnsupportedToastFor } from '../core-unsupported-toast';

beforeEach(() => _resetCoreUnsupportedToastsForTests());

describe('coreUnsupportedToastFor', () => {
  it('a panel-bus knob: one info toast, then none until the interval passes', () => {
    const t0 = 1_000_000;
    expect(coreUnsupportedToastFor('setPanelBusSidechain', t0)).toMatchObject({ type: 'info', title: 'Not on the new engine yet' });
    expect(coreUnsupportedToastFor('setPanelBusSidechain', t0 + 100)).toBeNull();
    expect(coreUnsupportedToastFor('setPanelBusMotion', t0 + 100)).not.toBeNull(); // per knob
    expect(coreUnsupportedToastFor('setPanelBusSidechain', t0 + CORE_UNSUPPORTED_TOAST_INTERVAL_MS)).not.toBeNull();
  });

  it('any other refused method: no toast (the panels already say those)', () => {
    expect(coreUnsupportedToastFor('createTrack')).toBeNull();
    expect(coreUnsupportedToastFor('getPanelBusSidechain')).toBeNull();
  });
});
