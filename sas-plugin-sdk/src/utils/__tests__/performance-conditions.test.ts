import { evaluateNotesForPass, shouldTriggerNote } from '../performance-conditions';
import type { PluginMidiNote } from '../../types/plugin-sdk.types';

const baseNote: PluginMidiNote = {
  pitch: 36,
  startBeat: 0,
  durationBeats: 0.25,
  velocity: 100,
};

describe('performance-conditions', () => {
  it('handles probability 0, 1, determinism, and spread across 200 passes', () => {
    const neverNote = { ...baseNote, probability: 0 };
    const alwaysNote = { ...baseNote, probability: 1 };
    expect(shouldTriggerNote(neverNote, { loopPassIndex: 0, seed: 42 })).toBe(false);
    expect(shouldTriggerNote(alwaysNote, { loopPassIndex: 0, seed: 42 })).toBe(true);

    const half = { ...baseNote, probability: 0.5 };
    let hitsA = 0;
    let hitsB = 0;
    for (let pass = 0; pass < 200; pass += 1) {
      const a = shouldTriggerNote(half, { loopPassIndex: pass, seed: 7 }, 0);
      const b = shouldTriggerNote(half, { loopPassIndex: pass, seed: 7 }, 0);
      expect(a).toBe(b);
      if (a) hitsA += 1;
      if (shouldTriggerNote(half, { loopPassIndex: pass, seed: 99 }, 0)) hitsB += 1;
    }
    expect(hitsA).toBeGreaterThan(60);
    expect(hitsA).toBeLessThan(140);
    expect(hitsB).toBeGreaterThan(60);
    expect(hitsB).toBeLessThan(140);
  });

  it('evaluates Elektron-style A:B cycleCondition rules and invert', () => {
    const fourOfFour = { ...baseNote, cycleCondition: { pass: 4, of: 4 } };
    const fired = Array.from({ length: 12 }, (_, i) =>
      shouldTriggerNote(fourOfFour, { loopPassIndex: i }),
    );
    expect(fired.map((v, i) => (v ? i : -1)).filter((i) => i >= 0)).toEqual([3, 7, 11]);

    const oneOfFour = { ...baseNote, cycleCondition: { pass: 1, of: 4 } };
    expect(shouldTriggerNote(oneOfFour, { loopPassIndex: 0 })).toBe(true);
    expect(shouldTriggerNote(oneOfFour, { loopPassIndex: 1 })).toBe(false);
    expect(shouldTriggerNote(oneOfFour, { loopPassIndex: 4 })).toBe(true);

    const inverted = { ...baseNote, cycleCondition: { pass: 4, of: 4, invert: true } };
    expect(shouldTriggerNote(inverted, { loopPassIndex: 3 })).toBe(false);
    expect(shouldTriggerNote(inverted, { loopPassIndex: 2 })).toBe(true);

    // Invalid cycleCondition falls back to allowing the note.
    const invalid = { ...baseNote, cycleCondition: { pass: 1, of: 0 } };
    expect(shouldTriggerNote(invalid, { loopPassIndex: 0 })).toBe(true);
  });

  it('enforces triggerMode and filters via evaluateNotesForPass', () => {
    const notes: PluginMidiNote[] = [
      { ...baseNote, pitch: 60, triggerMode: 'always' },
      { ...baseNote, pitch: 62, triggerMode: 'first-pass' },
      { ...baseNote, pitch: 64, triggerMode: 'on-exit-fill' },
    ];
    expect(evaluateNotesForPass(notes, { loopPassIndex: 0 }).map((n) => n.pitch)).toEqual([60, 62]);
    expect(evaluateNotesForPass(notes, { loopPassIndex: 1 }).map((n) => n.pitch)).toEqual([60]);
    expect(
      evaluateNotesForPass(notes, { loopPassIndex: 1, isExitFillPass: true }).map((n) => n.pitch),
    ).toEqual([60, 64]);
  });
});
