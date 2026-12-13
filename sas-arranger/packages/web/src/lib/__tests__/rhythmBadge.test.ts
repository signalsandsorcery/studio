import { describe, expect, it } from 'vitest';

import { RHYTHM_BADGE, rhythmRowLabel } from '../rhythmBadge';

describe('rhythmRowLabel', () => {
  it('badges a generic loop the brain classified, by its job', () => {
    expect(rhythmRowLabel('beat1', { class: 'foundation', strength: 0.9, kick: true, v: 'rf-1', role: 'drums' })).toBe(
      `beat1 ${RHYTHM_BADGE.foundation}`
    );
    expect(rhythmRowLabel('fx1', { class: 'fx_accent', strength: 0.4, kick: false, v: 'rf-1', role: 'fx' })).toBe(
      `fx1 ${RHYTHM_BADGE.fx_accent}`
    );
  });

  it('leaves kit pieces (stamp without role) and unanalysed rows alone', () => {
    expect(rhythmRowLabel('kick1', { class: 'foundation', strength: 0.8, kick: true, v: 'rf-1' })).toBe('kick1');
    expect(rhythmRowLabel('bass1', undefined)).toBe('bass1');
    expect(rhythmRowLabel('pad1', null)).toBe('pad1');
  });

  it('has one distinct badge per class', () => {
    expect(new Set(Object.values(RHYTHM_BADGE)).size).toBe(4);
  });
});
