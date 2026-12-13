/**
 * S-243: arrangement_export's optional `name` and `tail` params (pure parse).
 */
import { parseExportParams } from '../arrangement-export-tools';

const parse = (p: Record<string, unknown>): ReturnType<typeof parseExportParams> => parseExportParams(p, '/tmp/exports');

describe('S-243: arrangement_export name + tail', () => {
  it('no name, no tail: the name is left to the handler; no tail = the export\'s auto default', () => {
    const r = parse({});
    expect(r.ok && r.options.name).toBeFalsy();
    expect(r.ok && r.options.tail).toBeUndefined();
  });

  it('a name is trimmed and capped; an empty / non-text name is refused', () => {
    const r = parse({ name: '  fuckyak Bounce  ' });
    expect(r.ok && r.options.name).toBe('fuckyak Bounce');
    expect(parse({ name: 'x'.repeat(300) }).ok && (parse({ name: 'x'.repeat(300) }) as { options: { name: string } }).options.name.length).toBe(120);
    expect(parse({ name: '   ' })).toMatchObject({ ok: false });
    expect(parse({ name: 42 })).toMatchObject({ ok: false });
  });

  it('tail: "auto", a number of seconds or a numeric string; out of range or junk is refused', () => {
    expect((parse({ tail: 'auto' }) as { options: { tail: unknown } }).options.tail).toEqual({ mode: 'auto' });
    expect((parse({ tail: 1 }) as { options: { tail: unknown } }).options.tail).toEqual({ mode: 'fixed', seconds: 1 });
    expect((parse({ tail: '1.5' }) as { options: { tail: unknown } }).options.tail).toEqual({ mode: 'fixed', seconds: 1.5 });
    expect((parse({ tail: 0 }) as { options: { tail: unknown } }).options.tail).toEqual({ mode: 'fixed', seconds: 0 });
    expect(parse({ tail: 31 })).toMatchObject({ ok: false });
    expect(parse({ tail: -1 })).toMatchObject({ ok: false });
    expect(parse({ tail: 'forever' })).toMatchObject({ ok: false });
  });
});
