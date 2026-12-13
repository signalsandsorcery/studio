import { describe, expect, it } from 'vitest';

import {
  cachedNote,
  composeInstruction,
  createPendingFeedback,
  INSTRUCTION_MAX_CHARS,
  summarize,
  type PendingItem,
} from '../pendingFeedback';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
    key: () => null,
    get length() {
      return map.size;
    },
  } as Storage;
}

const A1 = { targetId: 'blk_01', label: 'A1 · GROOVE', kind: 'section' as const, atSec: 0 };
const SEAM = { targetId: 'seam_01', label: 'A1→A2', kind: 'seam' as const, atSec: 16 };

describe('pending feedback store', () => {
  it('stages a verdict against a target', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setVerdict('d1', A1, 'good');
    expect(store.list('d1')).toEqual([
      { targetId: 'blk_01', label: 'A1 · GROOVE', kind: 'section', atSec: 0, verdict: 'good' },
    ]);
  });

  it('toggles a verdict off when the same one is pressed again', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setVerdict('d1', A1, 'good');
    store.setVerdict('d1', A1, 'good');
    expect(store.list('d1')).toEqual([]);
  });

  it('replaces a verdict when a different one is pressed', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setVerdict('d1', A1, 'good');
    store.setVerdict('d1', A1, 'bad');
    expect(store.list('d1')[0].verdict).toBe('bad');
  });

  it('keeps a note and a verdict on one item', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setVerdict('d1', SEAM, 'bad');
    store.setNote('d1', SEAM, 'too abrupt');
    const [item] = store.list('d1');
    expect(item).toMatchObject({ targetId: 'seam_01', verdict: 'bad', note: 'too abrupt' });
    expect(store.list('d1')).toHaveLength(1);
  });

  it('drops the item once its last signal is cleared', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setNote('d1', A1, 'more pads');
    store.setNote('d1', A1, '   ');
    expect(store.list('d1')).toEqual([]);
  });

  it('scopes items per draft', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setVerdict('d1', A1, 'good');
    store.setVerdict('d2', SEAM, 'bad');
    expect(store.list('d1')).toHaveLength(1);
    expect(store.list('d2')[0].targetId).toBe('seam_01');
    store.clear('d1');
    expect(store.list('d1')).toEqual([]);
    expect(store.list('d2')).toHaveLength(1);
  });

  it('removes one item without touching the rest', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setVerdict('d1', A1, 'good');
    store.setVerdict('d1', SEAM, 'bad');
    store.remove('d1', 'blk_01');
    expect(store.list('d1').map((i) => i.targetId)).toEqual(['seam_01']);
  });

  it('survives corrupted storage', () => {
    const storage = memoryStorage();
    storage.setItem('arranger-pending-feedback-v1', '{not json');
    expect(createPendingFeedback(storage).list('d1')).toEqual([]);
  });

  it('persists across store instances (page reload)', () => {
    const storage = memoryStorage();
    createPendingFeedback(storage).setVerdict('d1', A1, 'bad');
    expect(createPendingFeedback(storage).list('d1')[0].verdict).toBe('bad');
  });
});

describe('cachedNote — text survives clicking away and back', () => {
  it('returns the note typed about that target', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setNote('d1', A1, 'bring the pads in later');
    store.setNote('d1', SEAM, 'too abrupt');
    // Aim at the seam, then back at A1: each box shows its own text.
    expect(cachedNote(store.list('d1'), 'seam_01')).toBe('too abrupt');
    expect(cachedNote(store.list('d1'), 'blk_01')).toBe('bring the pads in later');
  });

  it('survives a reload — the store is the cache, not component state', () => {
    const storage = memoryStorage();
    createPendingFeedback(storage).setNote('d1', A1, 'bring the pads in later');
    expect(cachedNote(createPendingFeedback(storage).list('d1'), 'blk_01')).toBe(
      'bring the pads in later'
    );
  });

  it('is empty for an unwritten target, one rated without words, and no aim', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setVerdict('d1', A1, 'good');
    expect(cachedNote(store.list('d1'), 'blk_01')).toBe('');
    expect(cachedNote(store.list('d1'), 'seam_01')).toBe('');
    expect(cachedNote(store.list('d1'), null)).toBe('');
  });

  it('keeps the note when the verdict is toggled off under it', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setNote('d1', SEAM, 'too abrupt');
    store.setVerdict('d1', SEAM, 'bad');
    store.setVerdict('d1', SEAM, 'bad'); // toggles the verdict off
    expect(cachedNote(store.list('d1'), 'seam_01')).toBe('too abrupt');
  });
});

describe('composeInstruction', () => {
  it('addresses each item as LABEL [THUMBS]: TEXT', () => {
    const items: PendingItem[] = [
      { targetId: 'blk_01', label: 'A1 · GROOVE', kind: 'section', note: 'drop the kick' },
      { targetId: 'seam_01', label: 'A1→A2', kind: 'seam', verdict: 'bad', note: 'too abrupt' },
      { targetId: 'blk_03', label: 'B1', kind: 'section', verdict: 'good' },
    ];
    expect(composeInstruction(items)).toBe(
      'A1 · GROOVE: drop the kick · A1→A2 [👎 bad]: too abrupt · B1 [👍 good]'
    );
  });

  it('carries the lock verdict in words', () => {
    expect(
      composeInstruction([
        { targetId: 'a', label: 'A1', kind: 'section', verdict: 'lock', note: 'this one is right' },
      ])
    ).toBe('A1 [🔒 keep as-is]: this one is right');
  });

  it('puts rated-but-unwritten targets after everything that was typed on', () => {
    const items: PendingItem[] = [
      { targetId: 'a', label: 'A1', kind: 'section', verdict: 'good' },
      { targetId: 'b', label: 'B1', kind: 'section', note: 'later pads' },
    ];
    expect(composeInstruction(items)).toBe('B1: later pads · A1 [👍 good]');
  });

  it('drops rated-only context rather than let it push past the gateway cap', () => {
    // Sized off the constant, not a literal: the cap is the gateway's to
    // move, and this test must keep testing the boundary when it does.
    const note = 'x'.repeat(INSTRUCTION_MAX_CHARS - 40);
    const items: PendingItem[] = [
      { targetId: 'b', label: 'B1', kind: 'section', note },
      ...Array.from({ length: 5 }, (_, i) => ({
        targetId: `r${i}`,
        label: `RATED${i}`,
        kind: 'section' as const,
        verdict: 'good' as const,
      })),
    ];
    const composed = composeInstruction(items);
    expect(composed).toBe(`B1: ${note}`);
    expect(composed.length).toBeLessThanOrEqual(INSTRUCTION_MAX_CHARS);
  });

  it('keeps rated-only context when there is room for it', () => {
    const items: PendingItem[] = [
      { targetId: 'b', label: 'B1', kind: 'section', note: 'later pads' },
      ...Array.from({ length: 5 }, (_, i) => ({
        targetId: `r${i}`,
        label: `RATED${i}`,
        kind: 'section' as const,
        verdict: 'good' as const,
      })),
    ];
    const composed = composeInstruction(items);
    expect(composed).toContain('RATED4 [👍 good]');
    expect(composed.length).toBeLessThanOrEqual(INSTRUCTION_MAX_CHARS);
  });

  it('is empty when nothing was typed', () => {
    expect(composeInstruction([{ targetId: 'b', label: 'A1', kind: 'section', verdict: 'good' }])).toBe(
      ''
    );
  });
});

describe('summarize', () => {
  it('counts verdicts and notes separately', () => {
    const summary = summarize([
      { targetId: 'a', label: 'A1', kind: 'section', verdict: 'good' },
      { targetId: 'b', label: 'A1→A2', kind: 'seam', verdict: 'bad', note: 'too abrupt' },
      { targetId: 'c', label: 'B1', kind: 'section', note: 'later pads' },
    ]);
    expect(summary.total).toBe(3);
    expect(summary.verdicts).toBe(2);
    expect(summary.notes).toBe(2);
    expect(summary.instructionTooLong).toBe(false);
    expect(summary.tooManyEvents).toBe(false);
  });

  it('flags an instruction past the gateway char limit', () => {
    const summary = summarize([
      { targetId: 'a', label: 'A1', kind: 'section', note: 'x'.repeat(INSTRUCTION_MAX_CHARS + 100) },
    ]);
    expect(summary.instructionTooLong).toBe(true);
  });

  it('accepts a full pass over a 15-target arrangement', () => {
    // 8 sections + 7 seams, each rated and given a realistic note — the case
    // the old 500-char cap made impossible in one submission.
    const items: PendingItem[] = Array.from({ length: 15 }, (_, i) => ({
      targetId: `t${i}`,
      label: i % 2 === 0 ? `A${i} · GROOVE` : `A${i}→A${i + 1}`,
      kind: (i % 2 === 0 ? 'section' : 'seam') as 'section' | 'seam',
      verdict: 'bad' as const,
      note: 'too abrupt here, ride it in with the pads',
    }));
    expect(summarize(items).instructionTooLong).toBe(false);
  });

  it('flags more verdicts than one POST accepts', () => {
    const items: PendingItem[] = Array.from({ length: 65 }, (_, i) => ({
      targetId: `blk_${i}`,
      label: `A${i}`,
      kind: 'section' as const,
      verdict: 'good' as const,
    }));
    expect(summarize(items).tooManyEvents).toBe(true);
  });
});

describe('seam zone items', () => {
  const TAIL = {
    targetId: 'seam_01:tail',
    label: 'end of A1',
    kind: 'seam' as const,
    zone: 'tail' as const,
    atSec: 12,
  };

  it('a zone and its whole handoff coexist as distinct entries', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setVerdict('d1', SEAM, 'good');
    store.setVerdict('d1', TAIL, 'bad');
    const items = store.list('d1');
    expect(items.map((item) => `${item.targetId}:${item.verdict}`)).toEqual([
      'seam_01:good',
      'seam_01:tail:bad',
    ]);
    expect(items[1].zone).toBe('tail');
  });

  it('a zone note is cached under the zone id, not the seam', () => {
    const store = createPendingFeedback(memoryStorage());
    store.setNote('d1', TAIL, 'fade to silence is too extreme');
    expect(cachedNote(store.list('d1'), 'seam_01:tail')).toBe('fade to silence is too extreme');
    expect(cachedNote(store.list('d1'), 'seam_01')).toBe('');
  });

  it('the composed instruction addresses the zone by its label', () => {
    // The zone's label is the address the worker reads — "end of A1" says
    // WHICH piece of the handoff the words are about.
    const instruction = composeInstruction([
      { ...TAIL, verdict: 'bad', note: 'fade to silence is too extreme, keep the layers going' },
    ]);
    expect(instruction).toBe(
      'end of A1 [👎 bad]: fade to silence is too extreme, keep the layers going'
    );
  });
});
