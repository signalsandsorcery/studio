/**
 * aimAtTime: the waveform's hover/click window. Pins that seams are hit by
 * their CORE blend window (the chip's rule), sections by their span, and
 * that nothing is aimed past the end of the mix.
 */
import { describe, expect, it } from 'vitest';

import type { FeedbackTarget } from '../feedbackTargets';
import { aimAtTime } from '../waveformAim';

const section = (id: string, startSec: number, endSec: number): FeedbackTarget => ({
  id,
  kind: 'section',
  label: id.toUpperCase(),
  startSec,
  endSec,
  seekSec: startSec,
  lengthBars: 16,
  hasBlend: false,
});

const seam: FeedbackTarget = {
  id: 'seam_01',
  kind: 'seam',
  label: 'A1→A2',
  startSec: 24, // widened handoff window: tail + blend + head
  endSec: 38,
  coreStartSec: 30,
  coreEndSec: 34,
  seekSec: 28,
  lengthBars: null,
  hasBlend: true,
};

const targets: FeedbackTarget[] = [section('blk_01', 0, 30), seam, section('blk_02', 34, 64)];

describe('aimAtTime', () => {
  it('aims a section by its span', () => {
    const aim = aimAtTime(targets, 10);
    expect(aim?.target.id).toBe('blk_01');
    expect([aim?.startSec, aim?.endSec]).toEqual([0, 30]);
  });

  it('aims a seam ONLY inside its core blend window — and lights up just that window', () => {
    const aim = aimAtTime(targets, 32);
    expect(aim?.target.id).toBe('seam_01');
    expect([aim?.startSec, aim?.endSec]).toEqual([30, 34]);
  });

  it("a click in the seam's widened tail still aims the outgoing section", () => {
    expect(aimAtTime(targets, 26)?.target.id).toBe('blk_01');
  });

  it('aims nothing past the end of the mix', () => {
    expect(aimAtTime(targets, 64)).toBeNull();
    expect(aimAtTime(targets, 999)).toBeNull();
  });
});
