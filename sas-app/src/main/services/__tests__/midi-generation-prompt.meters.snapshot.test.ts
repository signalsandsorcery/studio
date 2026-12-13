/**
 * Non-4/4 MIDI-generation prompt variants (Migration 078, P6) — snapshot
 * pins for the meter-family idiom prompts. Recorded once, then FROZEN, the
 * same discipline as the 4/4 pins in midi-generation-prompt.snapshot.test.ts
 * (which stay in their own file so the 4/4 .snap remains byte-untouched).
 *
 * Families covered: simple-triple (3/4 waltz), compound-duple (6/8),
 * compound-quadruple (12/8 shuffle), asymmetric (7/8 — fractional
 * qnPerBar 3.5 exercises the double-safe formatting).
 */

import { describe, it, expect } from '@jest/globals';
import {
  buildMidiGenerationSystemPrompt,
  type MidiGenerationPromptRequest,
} from '../midi-generation-prompt';
import { buildMidiContextSection } from '../midi-prompt-context';

const baseRequest: MidiGenerationPromptRequest = {
  description: 'a driving kick pattern',
  bars: 4,
  key: 'C',
  mode: 'major',
};

describe('buildMidiGenerationSystemPrompt (meter variants)', () => {
  it('3/4 waltz — simple triple idioms, 12-qn span', () => {
    const prompt = buildMidiGenerationSystemPrompt({ ...baseRequest, timeSignature: '3/4' });
    // Structural spot-checks BEFORE the pin so a broken snapshot re-record
    // can't silently freeze wrong content.
    expect(prompt).toContain('- Bars: 4 (3/4). Quarter-note timeline from 0 to 11.');
    expect(prompt).toContain('NO beats-2-and-4 backbeat in 3/4');
    expect(prompt).toContain('"time_signature": "3/4"');
    expect(prompt).toContain('(4 bars × 3 qn)');
    expect(prompt).toContain('between 9 and 11 qn');
    expect(prompt).toMatchSnapshot();
  });

  it('6/8 — compound duple idioms, slots are eighths', () => {
    const prompt = buildMidiGenerationSystemPrompt({ ...baseRequest, timeSignature: '6/8' });
    expect(prompt).toContain('- Bars: 4 (6/8). Quarter-note timeline from 0 to 11.');
    expect(prompt).toContain('the SECOND pulse (slot 4 of 6, 1.5 qn into the bar)');
    expect(prompt).toContain('grouped 3+3');
    expect(prompt).toContain('"time_signature": "6/8"');
    expect(prompt).toMatchSnapshot();
  });

  it('12/8 — shuffle idioms, four dotted pulses', () => {
    const prompt = buildMidiGenerationSystemPrompt({ ...baseRequest, timeSignature: '12/8' });
    expect(prompt).toContain('- Bars: 4 (12/8). Quarter-note timeline from 0 to 23.');
    expect(prompt).toContain('pulses 2 and 4 (slots 4 and 10; 1.5 and 4.5 qn)');
    expect(prompt).toContain('feels like a swung 4/4');
    expect(prompt).toContain('(4 bars × 6 qn)');
    expect(prompt).toMatchSnapshot();
  });

  it('7/8 — asymmetric grouping 2+2+3, fractional 3.5-qn bars rendered cleanly', () => {
    const prompt = buildMidiGenerationSystemPrompt({ ...baseRequest, timeSignature: '7/8' });
    expect(prompt).toContain('- Bars: 4 (7/8). Quarter-note timeline from 0 to 13.');
    expect(prompt).toContain('grouped 2+2+3');
    expect(prompt).toContain('(4 bars × 3.5 qn)');
    // Last-bar window = totalQN − qnPerBar = 14 − 3.5 = 10.5 (halves as .5).
    expect(prompt).toContain('between 10.5 and 13 qn');
    expect(prompt).toMatchSnapshot();
  });

  it('7/8 with 3 bars — fractional TOTAL (10.5 qn) formats without float noise', () => {
    const prompt = buildMidiGenerationSystemPrompt({ ...baseRequest, bars: 3, timeSignature: '7/8' });
    expect(prompt).toContain('Total clip length: 10.5 quarter notes (3 bars × 3.5 qn)');
    expect(prompt).toContain('start_qn < 10.5');
  });
});

describe('buildMidiContextSection (meter variants)', () => {
  const chordProgression = {
    chordsPerBeat: ['C', 'C', 'C', 'G', 'G', 'G', 'F', 'F', 'F', 'G', 'G', 'G'],
    key: 'C',
  };

  it('6/8 chart — 6 slots per row + eighth-note slot header', () => {
    const section = buildMidiContextSection({ chordProgression, timeSignature: '6/8' });
    expect(section).toContain('Slots are eighth notes (0.5 qn each) — 6 slots per bar.');
    expect(section).toContain('Bar 1: C | C | C | G | G | G');
    expect(section).toContain('Bar 2: F | F | F | G | G | G');
    expect(section).toMatchSnapshot();
  });

  it('3/4 chart — 3 slots per row, NO slot-unit header (den = 4)', () => {
    const section = buildMidiContextSection({
      chordProgression: { chordsPerBeat: ['C', 'C', 'G', 'F', 'F', 'G'], key: 'C' },
      timeSignature: '3/4',
    });
    expect(section).not.toContain('Slots are');
    expect(section).toContain('Bar 1: C | C | G');
    expect(section).toContain('Bar 2: F | F | G');
  });

  it("absent meter ≡ explicit '4/4' (legacy identity)", () => {
    const legacy = buildMidiContextSection({ chordProgression });
    const explicit = buildMidiContextSection({ chordProgression, timeSignature: '4/4' });
    expect(explicit).toBe(legacy);
  });
});
