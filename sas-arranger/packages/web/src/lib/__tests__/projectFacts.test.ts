/**
 * Facts-line formatting: absent facts drop out, never render as blanks; BPM
 * shows at most one decimal and no trailing .0; keys keep scene order.
 */
import { describe, expect, it } from 'vitest';

import { projectFactsLine } from '../projectFacts';

describe('projectFactsLine', () => {
  it('renders the full line', () => {
    expect(
      projectFactsLine({
        bpm: 150,
        sample_rate: 48000,
        keys: ['F minor'],
        time_signatures: ['4/4'],
        scene_count: 4,
      })
    ).toBe('150 BPM · F minor · 4/4 · 48 kHz · 4 scenes');
  });

  it('strips a float bpm to at most one decimal', () => {
    const music = {
      bpm: 174.349,
      sample_rate: 44100,
      keys: [],
      time_signatures: [],
      scene_count: 1,
    };
    expect(projectFactsLine(music)).toBe('174.3 BPM · 44.1 kHz · 1 scene');
  });

  it('joins multiple keys and meters in scene order', () => {
    expect(
      projectFactsLine({
        bpm: 120,
        sample_rate: null,
        keys: ['F minor', 'Ab major'],
        time_signatures: ['4/4', '3/4'],
        scene_count: 3,
      })
    ).toBe('120 BPM · F minor / Ab major · 4/4, 3/4 · 3 scenes');
  });

  it('drops absent facts instead of rendering blanks', () => {
    expect(
      projectFactsLine({
        bpm: null,
        sample_rate: null,
        keys: [],
        time_signatures: [],
        scene_count: 2,
      })
    ).toBe('2 scenes');
  });

  it('says nothing before the first push', () => {
    expect(projectFactsLine(undefined)).toBeNull();
  });
});
