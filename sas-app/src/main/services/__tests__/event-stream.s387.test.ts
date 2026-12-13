/**
 * S-387: the one ordered event stream — seq allocation, the replay ring, and explicit gaps.
 */
import { EventStream, LIVE_ONLY_CHANNELS } from '../event-stream';

describe('EventStream (S-387)', () => {
  it('allocates monotonic seqs and frame ids carry the stream id', () => {
    const s = new EventStream({ streamId: 'abc123' });
    expect(s.nextSeq()).toBe(1);
    expect(s.nextSeq()).toBe(2);
    expect(s.currentSeq()).toBe(2);
    expect(s.frameId(7)).toBe('abc123:7');
  });

  it('records frames (keeping a given seq) and replays what came after a position', () => {
    const s = new EventStream({ streamId: 'aa' });
    s.record('domainEvent', { n: 1 }, s.nextSeq());
    s.record('mutation', { n: 2 });
    s.record('jobProgress', { n: 3 });
    expect(s.since('aa:1').frames.map((f) => f.data)).toEqual([{ n: 2 }, { n: 3 }]);
    expect(s.since('2').frames.map((f) => f.seq)).toEqual([3]);
    expect(s.since('aa:3')).toEqual({ frames: [] });
  });

  it('live-only presence channels get no seq and are never recorded', () => {
    const s = new EventStream({ streamId: 'aa' });
    for (const ch of LIVE_ONLY_CHANNELS) expect(s.record(ch, {})).toBeUndefined();
    expect(s.currentSeq()).toBe(0);
    expect(s.since('0').frames).toEqual([]);
  });

  it('a position from another boot replays the whole ring with a restarted gap', () => {
    const s = new EventStream({ streamId: 'new' });
    s.record('mutation', { n: 1 });
    const r = s.since('old:99');
    expect(r.gap).toEqual({ reason: 'restarted', requested: 'old:99', oldestSeq: 1, streamId: 'new' });
    expect(r.frames).toHaveLength(1);
  });

  it('a position ahead of the stream is reported, not silently empty', () => {
    const s = new EventStream({ streamId: 'aa' });
    s.record('mutation', {});
    expect(s.since('aa:50').gap?.reason).toBe('ahead');
  });

  it('frames the ring evicted are reported as a gap; a hole from live-only frames is not', () => {
    const s = new EventStream({ streamId: 'aa', capacity: 3 });
    for (let i = 1; i <= 5; i++) s.record('mutation', { i });
    const r = s.since('aa:1');
    expect(r.gap?.reason).toBe('evicted');
    expect(r.gap?.oldestSeq).toBe(3);
    expect(r.frames.map((f) => f.seq)).toEqual([3, 4, 5]);
    expect(s.since('aa:2').gap).toBeUndefined();

    const t = new EventStream({ streamId: 'bb', capacity: 10 });
    t.record('mutation', {});
    t.nextSeq(); // a seq used by a frame that was never recorded
    t.record('mutation', {});
    expect(t.since('bb:1')).toEqual({ frames: [expect.objectContaining({ seq: 3 })] });
  });

  it('unparseable positions replay nothing', () => {
    const s = new EventStream({ streamId: 'aa' });
    s.record('mutation', {});
    expect(s.since('not-a-position')).toEqual({ frames: [] });
    expect(EventStream.parsePosition('ab:12')).toEqual({ streamId: 'ab', seq: 12 });
    expect(EventStream.parsePosition(' 5 ')).toEqual({ seq: 5 });
  });
});
