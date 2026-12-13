import { EventCoalescer } from '../coalesce';
import type { DomainEvent } from '../../../shared/types/domain-events';

function evt(seed: string): DomainEvent & { type: 'scene:created' } {
  return {
    type: 'scene:created',
    timestamp: 0,
    payload: { sceneId: seed, name: seed },
  };
}

describe('EventCoalescer', () => {
  it('flushes a single event after the configured window', (done) => {
    const flushed: DomainEvent[][] = [];
    const c = new EventCoalescer((b) => flushed.push(b), { windowMs: 10 });
    c.push(evt('a'));
    expect(flushed).toHaveLength(0); // not yet
    setTimeout(() => {
      expect(flushed).toHaveLength(1);
      expect(flushed[0]).toHaveLength(1);
      done();
    }, 30);
  });

  it('coalesces multiple events that arrive inside the window', (done) => {
    const flushed: DomainEvent[][] = [];
    const c = new EventCoalescer((b) => flushed.push(b), { windowMs: 20 });
    c.push(evt('a'));
    c.push(evt('b'));
    c.push(evt('c'));
    expect(flushed).toHaveLength(0);
    setTimeout(() => {
      expect(flushed).toHaveLength(1);
      // All events are scene:created in this test; map their payloads.
      const ids = flushed[0].map((e) =>
        e.type === 'scene:created' ? e.payload.sceneId : null
      );
      expect(ids).toEqual(['a', 'b', 'c']);
      done();
    }, 50);
  });

  it('forces a flush when maxBatch is hit', () => {
    const flushed: DomainEvent[][] = [];
    const c = new EventCoalescer((b) => flushed.push(b), { windowMs: 1000, maxBatch: 3 });
    c.push(evt('a'));
    c.push(evt('b'));
    c.push(evt('c')); // hits maxBatch — flushes synchronously
    expect(flushed).toHaveLength(1);
    expect(flushed[0]).toHaveLength(3);
    expect(c.pendingCount).toBe(0);
  });

  it('flushNow drains pending immediately', () => {
    const flushed: DomainEvent[][] = [];
    const c = new EventCoalescer((b) => flushed.push(b), { windowMs: 1000 });
    c.push(evt('a'));
    c.flushNow();
    expect(flushed).toHaveLength(1);
    expect(c.pendingCount).toBe(0);
  });

  it('clear discards pending events without dispatching', () => {
    const flushed: DomainEvent[][] = [];
    const c = new EventCoalescer((b) => flushed.push(b), { windowMs: 1000 });
    c.push(evt('a'));
    c.clear();
    c.flushNow();
    expect(flushed).toHaveLength(0);
  });

  it('survives a flush handler that throws', (done) => {
    const flushed: DomainEvent[][] = [];
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const c = new EventCoalescer(
      (b) => {
        flushed.push(b);
        throw new Error('boom');
      },
      { windowMs: 5 }
    );
    c.push(evt('a'));
    setTimeout(() => {
      expect(flushed).toHaveLength(1);
      // Subsequent push still works.
      c.push(evt('b'));
      setTimeout(() => {
        expect(flushed).toHaveLength(2);
        errSpy.mockRestore();
        done();
      }, 20);
    }, 20);
  });
});
