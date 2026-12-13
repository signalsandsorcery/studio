import { describe, expect, it } from 'vitest';

import { createOutbox, groupByDraft, type OutboxEvent } from '../outbox';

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

describe('feedback outbox', () => {
  it('enqueues and flushes per-draft batches', async () => {
    const outbox = createOutbox(memoryStorage());
    outbox.enqueue({ draftId: 'd1', block_id: 'blk_01', verdict: 'lock' });
    outbox.enqueue({ draftId: 'd1', block_id: 'blk_02', verdict: 'bad', tap_time_seconds: 3 });
    outbox.enqueue({ draftId: 'd2', block_id: 'blk_01', verdict: 'good' });
    expect(outbox.pending()).toHaveLength(3);

    const sent: Array<[string, number]> = [];
    const result = await outbox.flush(async (draftId, events) => {
      sent.push([draftId, events.length]);
    });
    expect(result).toEqual({ sent: 3, remaining: 0 });
    expect(sent).toEqual([
      ['d1', 2],
      ['d2', 1],
    ]);
    expect(outbox.pending()).toHaveLength(0);
  });

  it('keeps failed batches queued for the next flush', async () => {
    const outbox = createOutbox(memoryStorage());
    outbox.enqueue({ draftId: 'ok', block_id: 'b', verdict: 'good' });
    outbox.enqueue({ draftId: 'down', block_id: 'b', verdict: 'bad' });

    const result = await outbox.flush(async (draftId) => {
      if (draftId === 'down') throw new Error('offline');
    });
    expect(result.sent).toBe(1);
    expect(result.remaining).toBe(1);
    expect(outbox.pending()[0].draftId).toBe('down');

    const retry = await outbox.flush(async () => undefined);
    expect(retry).toEqual({ sent: 1, remaining: 0 });
  });

  it('survives corrupted storage', () => {
    const storage = memoryStorage();
    storage.setItem('arranger-feedback-outbox-v1', '{not json');
    const outbox = createOutbox(storage);
    expect(outbox.pending()).toEqual([]);
  });

  it('groupByDraft preserves order within a draft', () => {
    const events: OutboxEvent[] = [
      { draftId: 'd', block_id: 'a', verdict: 'bad', queuedAt: 1 },
      { draftId: 'd', block_id: 'a', verdict: 'lock', queuedAt: 2 },
    ];
    expect(groupByDraft(events).get('d')?.map((e) => e.verdict)).toEqual(['bad', 'lock']);
  });
});
