/**
 * @jest-environment node
 *
 * arrangement_export (S-062): the param contract (pure). S-591C: the cases that ran the legacy final export over the
 * legacy arrangement runtime are gone with it; a core project's export is core-transport-handlers.ts (S-522).
 */
import * as os from 'os';
import * as path from 'path';

import { parseExportParams } from '../arrangement-export-tools';

describe('parseExportParams', () => {
  const dest = '/exports';
  const ok = (params: Record<string, unknown>) => {
    const r = parseExportParams(params, dest);
    if (!r.ok) throw new Error(r.message);
    return r.options;
  };
  const err = (params: Record<string, unknown>): string => {
    const r = parseExportParams(params, dest);
    if (r.ok) throw new Error('expected a refusal');
    return r.message;
  };

  it('defaults: Mix + master, Streaming, 24-bit master, 32f stems, device rate, render stale', () => {
    expect(ok({})).toEqual({
      destination: path.resolve(dest),
      mix: true, master: true, stems: false, editableStems: false, ableton: false,
      preset: 'streaming', masterBitDepth: 24, stemBitDepth: 32, renderStale: true,
    });
  });

  it('outputs + the boolean flags combine', () => {
    expect(ok({ outputs: ['master'], stems: true, ableton: true })).toMatchObject({ mix: false, master: true, stems: true, ableton: true, editableStems: false });
    expect(ok({ editableStems: true })).toMatchObject({ mix: true, master: true, editableStems: true });
    expect(err({ outputs: [] })).toMatch(/at least one output/);
    expect(err({ outputs: ['flac'] })).toMatch(/outputs must be/);
  });

  it('a target or ceiling alone implies custom; the presets refuse overrides', () => {
    expect(ok({ targetLufs: -16 })).toMatchObject({ preset: 'custom', targetLufs: -16, ceilingDbtp: -1 });
    expect(ok({ target: -12, ceiling: -2 })).toMatchObject({ preset: 'custom', targetLufs: -12, ceilingDbtp: -2 });
    expect(ok({ preset: 'loud' })).toMatchObject({ preset: 'loud' });
    expect(ok({ preset: 'loud' }).targetLufs).toBeUndefined();
    expect(err({ preset: 'loud', targetLufs: -10 })).toMatch(/go with preset "custom"/);
    expect(err({ preset: 'vinyl' })).toMatch(/preset must be/);
  });

  it("validates sas-audio-tool's ranges, the bit depths and the delivery rate", () => {
    expect(err({ targetLufs: -0.5 })).toMatch(/\[-60, -1\]/);
    expect(err({ ceilingDbtp: 0.5 })).toMatch(/\[-20, 0\]/);
    expect(err({ targetLufs: 'loud' })).toMatch(/number/);
    expect(err({ bitDepth: 8 })).toMatch(/16, 24 or 32/);
    expect(err({ stemBitDepth: 16 })).toMatch(/24 or 32/);
    expect(err({ sampleRate: 22050 })).toMatch(/44100, 48000, 96000/);
    expect(err({ outputs: ['mix'], sampleRate: 44100 })).toMatch(/MASTER delivery rate/);
    expect(ok({ bitDepth: 16, stemBitDepth: 24, sampleRate: 44100 })).toMatchObject({ masterBitDepth: 16, stemBitDepth: 24, sampleRate: 44100 });
  });

  it('expands ~ in the destination and honours renderStale:false', () => {
    expect(ok({ path: '~/Desktop', renderStale: false })).toMatchObject({ destination: path.join(os.homedir(), 'Desktop'), renderStale: false });
    expect(err({ path: '  ' })).toMatch(/folder path/);
  });
});
