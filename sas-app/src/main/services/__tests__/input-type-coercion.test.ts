/**
 * Tests for `coerceInputParams` — the registry-side string→typed shim
 * that runs after alias normalization. See `input-type-coercion.ts` and
 * C-6 in `docs/chat-cli-architecture.md`.
 */

import { coerceInputParams } from '../input-type-coercion';
import type { ToolInputSchema } from '../../../shared/types/tool-registry.types';

describe('coerceInputParams', () => {
  it('returns a new object even when nothing is coerced', () => {
    const params = { sceneId: 'abc' };
    const out = coerceInputParams(undefined, params);
    expect(out).toEqual(params);
    expect(out).not.toBe(params);
  });

  it('coerces declared booleans from "true"/"false"', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: { mute: { type: 'boolean' } },
    };
    expect(coerceInputParams(schema, { mute: 'true' })).toEqual({ mute: true });
    expect(coerceInputParams(schema, { mute: 'false' })).toEqual({ mute: false });
  });

  it('treats "1" as true and "0" as false for boolean schemas (CLI argv shape)', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: { enabled: { type: 'boolean' } },
    };
    expect(coerceInputParams(schema, { enabled: '1' })).toEqual({ enabled: true });
    expect(coerceInputParams(schema, { enabled: '0' })).toEqual({ enabled: false });
  });

  it('coerces declared integers via parseInt', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: { bars: { type: 'integer' } },
    };
    expect(coerceInputParams(schema, { bars: '4' })).toEqual({ bars: 4 });
    expect(coerceInputParams(schema, { bars: '-2' })).toEqual({ bars: -2 });
  });

  it('coerces declared numbers via Number()', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: { bpm: { type: 'number' } },
    };
    expect(coerceInputParams(schema, { bpm: '120' })).toEqual({ bpm: 120 });
    expect(coerceInputParams(schema, { bpm: '90.5' })).toEqual({ bpm: 90.5 });
  });

  it('leaves unparseable integers / numbers as strings (validator sees the bad input)', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: {
        bars: { type: 'integer' },
        bpm: { type: 'number' },
      },
    };
    expect(coerceInputParams(schema, { bars: 'abc' })).toEqual({ bars: 'abc' });
    expect(coerceInputParams(schema, { bpm: 'nope' })).toEqual({ bpm: 'nope' });
  });

  it('passes string-typed props through unchanged', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: { name: { type: 'string' } },
    };
    expect(coerceInputParams(schema, { name: 'Bass' })).toEqual({ name: 'Bass' });
    expect(coerceInputParams(schema, { name: '4' })).toEqual({ name: '4' });
  });

  it('best-effort coerces props with no declared type (CLI legacy fallback)', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: { value: {} },
    };
    expect(coerceInputParams(schema, { value: 'true' })).toEqual({ value: true });
    expect(coerceInputParams(schema, { value: 'false' })).toEqual({ value: false });
    expect(coerceInputParams(schema, { value: '42' })).toEqual({ value: 42 });
    expect(coerceInputParams(schema, { value: '-3.14' })).toEqual({ value: -3.14 });
    expect(coerceInputParams(schema, { value: 'hello' })).toEqual({ value: 'hello' });
  });

  it('leaves already-typed values alone (no re-Number()ing of a real number)', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: {
        bars: { type: 'integer' },
        mute: { type: 'boolean' },
      },
    };
    expect(coerceInputParams(schema, { bars: 4, mute: true })).toEqual({ bars: 4, mute: true });
  });

  it('keys not declared in the schema take the best-effort fallback path', () => {
    // Undeclared keys still get the CLI-legacy best-effort coercion
    // ("99" → 99, "raw" stays a string). The validator runs after coercion,
    // so additional properties may be rejected there — but coercion never
    // drops or fails on them.
    const schema: ToolInputSchema = {
      type: 'object',
      properties: { bars: { type: 'integer' } },
    };
    const out = coerceInputParams(schema, { bars: '4', extra: '99', other: 'raw' });
    expect(out).toEqual({ bars: 4, extra: 99, other: 'raw' });
  });

  it('handles an empty params object', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: { bars: { type: 'integer' } },
    };
    expect(coerceInputParams(schema, {})).toEqual({});
  });

  it('coerces multiple properties in one pass', () => {
    const schema: ToolInputSchema = {
      type: 'object',
      properties: {
        bars: { type: 'integer' },
        bpm: { type: 'number' },
        mute: { type: 'boolean' },
        name: { type: 'string' },
      },
    };
    const out = coerceInputParams(schema, {
      bars: '8',
      bpm: '128',
      mute: 'true',
      name: '4',
    });
    expect(out).toEqual({ bars: 8, bpm: 128, mute: true, name: '4' });
  });
});


describe('S-291: union types, in their declared order', () => {
  it("arrangement_set_scene_gain's real schema: gainDb '-2' → -2, 'null' → null (both used to stay strings and be refused)", async () => {
    const { arrangement_set_scene_gain } = await import('../../tools/arrangement-kick-tools');
    const schema = arrangement_set_scene_gain.inputSchema;
    expect(coerceInputParams(schema, { scene: 'Chorus', gainDb: '-2' })).toEqual({ scene: 'Chorus', gainDb: -2 });
    expect(coerceInputParams(schema, { scene: 'Chorus', gainDb: '-1.5' })).toEqual({ scene: 'Chorus', gainDb: -1.5 });
    expect(coerceInputParams(schema, { scene: 'Chorus', gainDb: 'null' })).toEqual({ scene: 'Chorus', gainDb: null });
    expect(coerceInputParams(schema, { scene: 'Chorus', gainDb: null })).toEqual({ scene: 'Chorus', gainDb: null });
    expect(coerceInputParams(schema, { scene: 'Chorus', gainDb: 'loud' })).toEqual({ scene: 'Chorus', gainDb: 'loud' }); // refused by the handler
  });

  it('generic unions: boolean | null, integer | null; the declared order decides; single types unchanged', () => {
    const schema = {
      type: 'object' as const,
      properties: {
        flag: { type: ['boolean', 'null'] },
        count: { type: ['integer', 'null'] },
        label: { type: ['string', 'null'] },
        maybe: { type: ['null', 'string'] },
        plain: { type: 'boolean' },
      },
    } as unknown as ToolInputSchema;
    expect(coerceInputParams(schema, { flag: 'true', count: '3', label: 'null', maybe: 'null', plain: 'yes' })).toEqual({
      flag: true,
      count: 3,
      label: 'null',
      maybe: null,
      plain: false,
    });
    expect(coerceInputParams(schema, { flag: 'null', count: '3.5' })).toEqual({ flag: null, count: '3.5' });
  });
});
