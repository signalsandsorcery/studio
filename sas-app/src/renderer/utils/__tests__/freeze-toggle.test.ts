/**
 * S-157 (Steve, D-067): the ❄ toggle — scene tabs and Freeze ALL — follows ONE rule:
 * n < m freezes the remaining tracks; m / m unfreezes all; while a batch runs a click does nothing
 * (never the reversed operation) and the button says what it is doing; a freeze pass that changed
 * nothing because tracks refused must not trap the button — the next click unfreezes.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';

import {
  ALL_SCENES,
  beginFreezeBatch,
  endFreezeBatch,
  freezeBatchDirection,
  freezeToggleIntent,
  freezeToggleView,
  isFreezeStuck,
  resetFreezeToggleForTests,
} from '../freeze-toggle';

beforeEach(() => resetFreezeToggleForTests());

describe('the rule', () => {
  it('n < m freezes the remaining; m / m unfreezes all; nothing freezable = no control', () => {
    expect(freezeToggleIntent({ frozen: 3, freezable: 10 }, 's1')).toBe('freeze');
    expect(freezeToggleIntent({ frozen: 0, freezable: 10 }, 's1')).toBe('freeze');
    expect(freezeToggleIntent({ frozen: 10, freezable: 10 }, 's1')).toBe('unfreeze');
    expect(freezeToggleIntent({ frozen: 0, freezable: 0 }, 's1')).toBeNull();
    expect(freezeToggleIntent(undefined, 's1')).toBeNull();
  });

  it('a freeze pass that froze nothing while tracks refused: the next click UNFREEZES (the button is never trapped)', () => {
    beginFreezeBatch('s1', 'freeze');
    endFreezeBatch('s1', { direction: 'freeze', done: 0, failed: 2 });
    expect(isFreezeStuck('s1')).toBe(true);
    expect(freezeToggleIntent({ frozen: 8, freezable: 10 }, 's1')).toBe('unfreeze');
    expect(freezeToggleView({ frozen: 8, freezable: 10 }, 's1', '"verse"', { here: false, elsewhere: false }).title).toContain('could not be frozen');
    // Nothing frozen at all: there is nothing to unfreeze — still a freeze.
    expect(freezeToggleIntent({ frozen: 0, freezable: 10 }, 's1')).toBe('freeze');
  });

  it('stuck clears after a clean freeze pass or an unfreeze; other scopes are unaffected', () => {
    endFreezeBatch('s1', { direction: 'freeze', done: 0, failed: 1 });
    expect(isFreezeStuck('s2')).toBe(false);
    endFreezeBatch('s1', { direction: 'unfreeze', done: 8, failed: 0 });
    expect(isFreezeStuck('s1')).toBe(false);
    // S-158: a pass that froze some but refused one is stuck too — the live tracks left are the refusers.
    endFreezeBatch('s1', { direction: 'freeze', done: 1, failed: 1 });
    expect(isFreezeStuck('s1')).toBe(true);
    endFreezeBatch('s1', { direction: 'freeze', done: 1, failed: 0 });
    expect(isFreezeStuck('s1')).toBe(false);
    // A partial pass that froze nothing and refused nothing (all skipped) is not "stuck".
    endFreezeBatch('s1', { direction: 'freeze', done: 0, failed: 0 });
    expect(isFreezeStuck('s1')).toBe(false);
  });
});

describe('the view during a batch', () => {
  it('busy here: "Freezing 3/10…", disabled, a click does nothing (no intent)', () => {
    beginFreezeBatch('s1', 'freeze');
    const v = freezeToggleView({ frozen: 3, freezable: 10 }, 's1', '"verse"', { here: true, elsewhere: false });
    expect(v).toMatchObject({ intent: null, disabled: true, busyLabel: 'Freezing 3/10…' });
  });

  it('an unfreeze batch says Unfreezing — whatever the counts show mid-way', () => {
    beginFreezeBatch(ALL_SCENES, 'unfreeze');
    expect(freezeBatchDirection(ALL_SCENES)).toBe('unfreeze');
    const v = freezeToggleView({ frozen: 7, freezable: 10 }, ALL_SCENES, 'ALL scenes', { here: true, elsewhere: false });
    expect(v.busyLabel).toBe('Unfreezing 7/10…');
    expect(v.intent).toBeNull();
  });

  it('another batch running: disabled, says so', () => {
    const v = freezeToggleView({ frozen: 10, freezable: 10 }, 's2', '"chorus"', { here: false, elsewhere: true });
    expect(v).toMatchObject({ intent: null, disabled: true });
    expect(v.title).toContain('Another freeze is running');
  });

  it('idle: the intent and a title that says it', () => {
    expect(freezeToggleView({ frozen: 10, freezable: 10 }, 's1', '"verse"', { here: false, elsewhere: false })).toMatchObject({
      intent: 'unfreeze',
      disabled: false,
      busyLabel: null,
      title: 'Unfreeze "verse" (10/10 frozen)',
    });
    expect(freezeToggleView({ frozen: 4, freezable: 10 }, 's1', '"verse"', { here: false, elsewhere: false }).title).toBe(
      'Freeze the remaining tracks in "verse" (4/10 frozen)'
    );
  });
});
