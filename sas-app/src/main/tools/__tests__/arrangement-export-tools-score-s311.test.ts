/**
 * @jest-environment node
 *
 * S-311 (D-130 / D-131): arrangement_export's `score` and `scoreNotes` inputs — the score is on and its
 * notes off unless asked (the export writes both explicitly into export.json's options; the request only
 * carries a non-default), described plainly, in the schema an agent sees.
 */
import { arrangement_export, parseExportParams } from '../arrangement-export-tools';

const parse = (params: Record<string, unknown>): Record<string, unknown> => {
  const parsed = parseExportParams(params, '/Exports');
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.options as unknown as Record<string, unknown>;
};

describe('arrangement_export: score / scoreNotes', () => {
  it('defaults: neither in the request (the export writes score true, scoreNotes false)', () => {
    const options = parse({});
    expect(options).not.toHaveProperty('score');
    expect(options).not.toHaveProperty('scoreNotes');
  });

  it('scoreNotes true asks for the notes; score false drops the score (and its notes with it)', () => {
    expect(parse({ scoreNotes: true })).toMatchObject({ scoreNotes: true });
    const off = parse({ score: false, scoreNotes: true });
    expect(off).toMatchObject({ score: false });
    expect(off).not.toHaveProperty('scoreNotes');
  });

  it('the schema an agent sees: two booleans, described plainly', () => {
    const props = (arrangement_export.inputSchema as { properties: Record<string, { type: string; description: string }> }).properties;
    expect(props.score).toMatchObject({ type: 'boolean' });
    expect(props.scoreNotes).toMatchObject({ type: 'boolean' });
    expect(props.scoreNotes.description).toMatch(/played notes per layer/);
    expect(arrangement_export.description).toContain('scoreNotes (default false: include the played notes per layer in the score)');
  });
});
