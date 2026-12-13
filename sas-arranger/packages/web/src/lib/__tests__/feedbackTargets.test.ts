import { computeBlockSpans, type ArrangementContract } from '@signalsandsorcery/arranger-contract';
import { describe, expect, it } from 'vitest';

import {
  buildFeedbackTargets,
  parseTargetId,
  seamIdForOrdinal,
  subTargetId,
  targetAcceptsLock,
  targetAtTime,
  SEAM_LEAD_IN_SEC,
} from '../feedbackTargets';

function section(id: string, handle: string, sceneId: string, bars = 8): unknown {
  return {
    block_id: id,
    kind: 'section',
    scene_id: sceneId,
    section_handle: handle,
    form_role: 'groove',
    length_bars: bars,
    time_signature: '4/4',
    lanes: [],
  };
}

function blend(id: string, from: string, to: string, label?: string, bars = 2): unknown {
  return {
    block_id: id,
    kind: 'blend',
    from_scene: from,
    to_scene: to,
    ...(label ? { seam_label: label } : {}),
    length_bars: bars,
    time_signature: '4/4',
    lanes: [],
  };
}

function contractOf(blocks: unknown[]): ArrangementContract {
  return {
    contract_version: 'arrangement/0',
    bundle_hash: 'h',
    project_bpm: 120,
    sample_rate: 48000,
    generator: { name: 'test', version: '1', seed: 1 },
    stem_refs: {},
    blocks,
    mix: { stem_gain_db: {} },
  } as unknown as ArrangementContract;
}

describe('buildFeedbackTargets', () => {
  it('interleaves seams between every adjacent section pair', () => {
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a'),
      blend('blk_02', 'scene-a', 'scene-b', 'A1→A2'),
      section('blk_03', 'A2', 'scene-b'),
    ]);
    const targets = buildFeedbackTargets(contract, computeBlockSpans(contract));

    expect(targets.map((t) => `${t.kind}:${t.label}`)).toEqual([
      'section:A1 · GROOVE',
      'seam:A1→A2',
      'section:A2 · GROOVE',
    ]);
    expect(targets[1].id).toBe('seam_01');
    expect(targets[1].hasBlend).toBe(true);
  });

  it('emits a seam even when no blend block renders one', () => {
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a'),
      section('blk_02', 'B1', 'scene-b'),
    ]);
    const targets = buildFeedbackTargets(contract, computeBlockSpans(contract));

    expect(targets).toHaveLength(3);
    const seam = targets[1];
    expect(seam.id).toBe('seam_01');
    expect(seam.label).toBe('A1→B1');
    expect(seam.hasBlend).toBe(false);
    // A hard cut's CORE is a zero-length window pinned to the boundary; the
    // selectable window widens over the neighbours' edge bars, because
    // that's where a cut's audio actually lives.
    expect(seam.coreStartSec).toBeCloseTo(targets[0].endSec, 6);
    expect(seam.coreEndSec).toBeCloseTo(targets[2].startSec, 6);
    expect(seam.startSec).toBeLessThan(targets[0].endSec);
    expect(seam.endSec).toBeGreaterThan(targets[2].startSec);
  });

  it('carries the bridged scene ids for the desktop compose handoff', () => {
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a'),
      blend('blk_02', 'scene-a', 'scene-b'),
      section('blk_03', 'B1', 'scene-b'),
    ]);
    const [, seam] = buildFeedbackTargets(contract, computeBlockSpans(contract));
    expect(seam.fromSceneId).toBe('scene-a');
    expect(seam.toSceneId).toBe('scene-b');
  });

  it('seeks a seam with a lead-in so the arrival is audible', () => {
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a'),
      blend('blk_02', 'scene-a', 'scene-b'),
      section('blk_03', 'A2', 'scene-b'),
    ]);
    const [, seam] = buildFeedbackTargets(contract, computeBlockSpans(contract));
    expect(seam.seekSec).toBeCloseTo(seam.startSec - SEAM_LEAD_IN_SEC, 6);
  });

  it('never seeks before zero when the first seam is early', () => {
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a', 1),
      blend('blk_02', 'scene-a', 'scene-b', undefined, 1),
      section('blk_03', 'A2', 'scene-b', 1),
    ]);
    const [, seam] = buildFeedbackTargets(contract, computeBlockSpans(contract));
    expect(seam.seekSec).toBeGreaterThanOrEqual(0);
  });

  it('numbers seams to match the gateway ids', () => {
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a'),
      section('blk_02', 'A2', 'scene-b'),
      section('blk_03', 'B1', 'scene-c'),
    ]);
    const targets = buildFeedbackTargets(contract, computeBlockSpans(contract));
    expect(targets.filter((t) => t.kind === 'seam').map((t) => t.id)).toEqual([
      seamIdForOrdinal(1),
      seamIdForOrdinal(2),
    ]);
  });

  it('returns nothing without a contract', () => {
    expect(buildFeedbackTargets(undefined, [])).toEqual([]);
  });
});

describe('seam zones', () => {
  it('splits a seam into tail / blend / head with proportional windows', () => {
    // 8-bar sections at 120bpm 4/4 → 2s per bar: A1 0–16s, blend 16–20s,
    // A2 20–36s. Tail = last 2 bars of A1, head = first bar of A2.
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a'),
      blend('blk_02', 'scene-a', 'scene-b', 'A1→A2'),
      section('blk_03', 'A2', 'scene-b'),
    ]);
    const [, seam] = buildFeedbackTargets(contract, computeBlockSpans(contract));
    const zones = seam.zones ?? [];
    expect(zones.map((z) => z.zone)).toEqual(['tail', 'blend', 'head']);
    const [tail, blendZone, head] = zones;

    expect(tail.id).toBe('seam_01:tail');
    expect(tail.label).toBe('end of A1');
    expect(tail.startSec).toBeCloseTo(12, 6);
    expect(tail.endSec).toBeCloseTo(16, 6);

    expect(blendZone.id).toBe('seam_01');
    expect(blendZone.startSec).toBeCloseTo(16, 6);
    expect(blendZone.endSec).toBeCloseTo(20, 6);

    expect(head.id).toBe('seam_01:head');
    expect(head.label).toBe('start of A2');
    expect(head.startSec).toBeCloseTo(20, 6);
    expect(head.endSec).toBeCloseTo(22, 6);

    // The seam's own window IS the zones' union, and the seek leads into it.
    expect(seam.startSec).toBeCloseTo(tail.startSec, 6);
    expect(seam.endSec).toBeCloseTo(head.endSec, 6);
    expect(seam.seekSec).toBeCloseTo(tail.startSec - SEAM_LEAD_IN_SEC, 6);
  });

  it('keeps the blend zone zero-width for a hard cut', () => {
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a'),
      section('blk_02', 'B1', 'scene-b'),
    ]);
    const [, seam] = buildFeedbackTargets(contract, computeBlockSpans(contract));
    const blendZone = (seam.zones ?? []).find((z) => z.zone === 'blend');
    expect(blendZone).toBeDefined();
    expect(blendZone!.startSec).toBeCloseTo(blendZone!.endSec, 6);
  });

  it('clamps edge zones to half the section — a 1-bar section keeps no edge', () => {
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a', 1),
      section('blk_02', 'B1', 'scene-b', 1),
    ]);
    const [, seam] = buildFeedbackTargets(contract, computeBlockSpans(contract));
    expect((seam.zones ?? []).map((z) => z.zone)).toEqual(['blend']);
  });

  it('a 3-bar section yields a 1-bar tail, not 2', () => {
    // 2s per bar: A1 0–6s, B1 6–12s. floor(3/2) = 1 bar tail → 4–6s.
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a', 3),
      section('blk_02', 'B1', 'scene-b', 3),
    ]);
    const [, seam] = buildFeedbackTargets(contract, computeBlockSpans(contract));
    const tail = (seam.zones ?? []).find((z) => z.zone === 'tail');
    expect(tail).toBeDefined();
    expect(tail!.startSec).toBeCloseTo(4, 6);
    expect(tail!.endSec).toBeCloseTo(6, 6);
  });
});

describe('target id grammar', () => {
  it('round-trips zone-qualified ids', () => {
    expect(subTargetId('seam_02', 'tail')).toBe('seam_02:tail');
    expect(parseTargetId('seam_02:tail')).toEqual({ baseId: 'seam_02', zone: 'tail' });
    expect(parseTargetId('seam_02:head')).toEqual({ baseId: 'seam_02', zone: 'head' });
    expect(parseTargetId('seam_02')).toEqual({ baseId: 'seam_02', zone: null });
  });

  it('passes section ids and unknown suffixes through untouched', () => {
    expect(parseTargetId('blk_05')).toEqual({ baseId: 'blk_05', zone: null });
    // An unknown suffix is NOT a seam id — it must not silently alias one.
    expect(parseTargetId('seam_02:middle')).toEqual({ baseId: 'seam_02:middle', zone: null });
  });
});

describe('targetAtTime', () => {
  const contract = contractOf([
    section('blk_01', 'A1', 'scene-a'),
    blend('blk_02', 'scene-a', 'scene-b', 'A1→A2'),
    section('blk_03', 'A2', 'scene-b'),
  ]);
  const targets = buildFeedbackTargets(contract, computeBlockSpans(contract));

  it('reports the seam while the blend plays, not its neighbours', () => {
    const seam = targets[1];
    const mid = (seam.startSec + seam.endSec) / 2;
    expect(targetAtTime(targets, mid)?.id).toBe('seam_01');
  });

  it('reports the section elsewhere', () => {
    expect(targetAtTime(targets, 0)?.id).toBe('blk_01');
    expect(targetAtTime(targets, targets[2].startSec + 0.5)?.id).toBe('blk_03');
  });

  it('reports the SECTION through the widened tail — only the core claims the seam', () => {
    const seam = targets[1];
    const tail = (seam.zones ?? []).find((z) => z.zone === 'tail');
    expect(tail).toBeDefined();
    const midTail = (tail!.startSec + tail!.endSec) / 2;
    expect(targetAtTime(targets, midTail)?.id).toBe('blk_01');
  });
});

describe('targetAcceptsLock', () => {
  it('is section-only — the gateway 422s lock on a seam', () => {
    const contract = contractOf([
      section('blk_01', 'A1', 'scene-a'),
      section('blk_02', 'A2', 'scene-b'),
    ]);
    const [sectionTarget, seamTarget] = buildFeedbackTargets(contract, computeBlockSpans(contract));
    expect(targetAcceptsLock(sectionTarget)).toBe(true);
    expect(targetAcceptsLock(seamTarget)).toBe(false);
    expect(targetAcceptsLock(null)).toBe(false);
  });
});
