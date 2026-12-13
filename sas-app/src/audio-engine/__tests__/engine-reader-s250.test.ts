/**
 * @jest-environment node
 *
 * S-250 — the engine bridge's socket reader:
 *   - a multi-byte UTF-8 character split between two TCP reads stays whole (it used to decode each
 *     read on its own: "Café 🎛" came out as "Caf�� …");
 *   - several messages in one read, and one message across many reads, each arrive exactly once;
 *   - a multi-MB message in 64 KB reads arrives once and intact. (The scaling is the S-250 benchmark's,
 *     not a timing assertion here: old 1,464 ms vs new 12 ms for 40 MB; 8,164 vs 24 ms for 96 MB.)
 *   - a reconnect starts clean: a partial line (or a split character) of the old stream never
 *     prefixes the new one.
 */
import { EngineClient } from '../engine-client';
import type { EngineEvent } from '../engine-client';

type Reader = { handleData(b: Buffer): void; resetReader(): void; partialLine: string[]; decoder: unknown };
const reader = (eng: EngineClient): Reader => eng as unknown as Reader;

function listen(eng: EngineClient): EngineEvent[] {
  const got: EngineEvent[] = [];
  eng.onEvent((e) => got.push(e));
  return got;
}
const frame = (params: Record<string, unknown>): Buffer =>
  Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'event.s250Probe', params })}\n`, 'utf8');

const NAME = 'Café 🎛 Kontakt — Ünïcødé ✓';

describe('UTF-8 across reads', () => {
  it('a message split at EVERY byte offset decodes to the same text', () => {
    const bytes = frame({ name: NAME });
    for (let cut = 1; cut < bytes.length; cut++) {
      const eng = new EngineClient();
      const got = listen(eng);
      reader(eng).handleData(bytes.subarray(0, cut));
      reader(eng).handleData(bytes.subarray(cut));
      expect(got).toHaveLength(1);
      expect(got[0].params.name).toBe(NAME);
    }
  });

  it('one byte per read still decodes whole', () => {
    const eng = new EngineClient();
    const got = listen(eng);
    const bytes = frame({ name: NAME });
    for (let i = 0; i < bytes.length; i++) reader(eng).handleData(bytes.subarray(i, i + 1));
    expect(got.map((e) => e.params.name)).toEqual([NAME]);
  });
});

describe('framing', () => {
  it('several messages in one read, and a trailing partial completed by the next read', () => {
    const eng = new EngineClient();
    const got = listen(eng);
    const three = Buffer.concat([frame({ n: 1 }), frame({ n: 2 }), frame({ n: 3 })]);
    const cut = three.length - 7;
    reader(eng).handleData(three.subarray(0, cut));
    expect(got.map((e) => e.params.n)).toEqual([1, 2]);
    reader(eng).handleData(three.subarray(cut));
    expect(got.map((e) => e.params.n)).toEqual([1, 2, 3]);
    expect(reader(eng).partialLine).toEqual([]);
  });

  it('a 6 MB message in 64 KB reads arrives once, intact', () => {
    const eng = new EngineClient();
    const got = listen(eng);
    const blob = 'A'.repeat(6 * 1024 * 1024) + NAME;
    const bytes = frame({ state: blob });
    for (let i = 0; i < bytes.length; i += 64 * 1024) reader(eng).handleData(bytes.subarray(i, i + 64 * 1024));
    expect(got).toHaveLength(1);
    expect(got[0].params.state).toBe(blob);
    expect(reader(eng).partialLine).toEqual([]);
  });

  it('blank lines are ignored; a bad line is logged and the stream carries on', () => {
    const eng = new EngineClient();
    const got = listen(eng);
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      reader(eng).handleData(Buffer.concat([Buffer.from('\n\n{not json}\n'), frame({ n: 7 })]));
      expect(got.map((e) => e.params.n)).toEqual([7]);
      expect(err).toHaveBeenCalledTimes(1);
    } finally {
      err.mockRestore();
    }
  });
});

describe('a reconnect starts clean', () => {
  it("the old stream's partial line and half character never prefix the new one", () => {
    const eng = new EngineClient();
    const got = listen(eng);
    const old = frame({ name: NAME });
    const splitInsideE = old.indexOf(Buffer.from('é', 'utf8')) + 1; // between the two bytes of "é"
    reader(eng).handleData(old.subarray(0, splitInsideE));
    expect(reader(eng).partialLine.length).toBeGreaterThan(0);
    reader(eng).resetReader(); // what connect() does for a new socket
    reader(eng).handleData(frame({ name: 'fresh' }));
    expect(got.map((e) => e.params.name)).toEqual(['fresh']);
  });
});

