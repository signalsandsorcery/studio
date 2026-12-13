/**
 * Unit tests for `normalizeInputAliases` and the registry-level
 * smoke test that proves the middleware runs before the handler.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { normalizeInputAliases } from '../input-alias-normalizer';
import { ToolRegistry } from '../tool-registry';
import type { ToolDefinition, ToolInputSchema } from '../../../shared/types/tool-registry.types';

describe('normalizeInputAliases', () => {
  const schema: ToolInputSchema = {
    type: 'object',
    properties: {
      trackGuid: { type: 'string', aliases: ['trackId', 'track'] } as unknown as Record<string, unknown>,
      presetPath: { type: 'string' },
    },
    required: ['presetPath'],
  };

  it('renames an alias key to its canonical form', () => {
    const out = normalizeInputAliases(schema, { trackId: 'A', presetPath: '/p' });
    expect(out).toEqual({ trackGuid: 'A', presetPath: '/p' });
  });

  it('renames every alias for the same canonical the same way', () => {
    expect(normalizeInputAliases(schema, { track: 'X' })).toEqual({ trackGuid: 'X' });
    expect(normalizeInputAliases(schema, { trackId: 'X' })).toEqual({ trackGuid: 'X' });
    expect(normalizeInputAliases(schema, { trackGuid: 'X' })).toEqual({ trackGuid: 'X' });
  });

  it('drops the alias when the canonical key is also explicitly provided', () => {
    // Caller passed both — explicit canonical wins, alias is dropped.
    const out = normalizeInputAliases(schema, { trackGuid: 'CANON', trackId: 'ALIAS' });
    expect(out).toEqual({ trackGuid: 'CANON' });
  });

  it('passes untagged keys through unchanged', () => {
    const out = normalizeInputAliases(schema, {
      trackId: 'A',
      presetPath: '/p',
      unrelated: 42,
    });
    expect(out).toEqual({ trackGuid: 'A', presetPath: '/p', unrelated: 42 });
  });

  it('returns a fresh object even when no rename happens (no leak of caller mutations)', () => {
    const input = { presetPath: '/p' };
    const out = normalizeInputAliases(schema, input);
    expect(out).toEqual({ presetPath: '/p' });
    expect(out).not.toBe(input);
  });

  it('is a no-op when the schema declares no aliases', () => {
    const noAliasSchema: ToolInputSchema = {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: [] as string[],
    };
    const out = normalizeInputAliases(noAliasSchema, { name: 'X', extra: 1 });
    expect(out).toEqual({ name: 'X', extra: 1 });
  });

  it('handles undefined schema gracefully', () => {
    const out = normalizeInputAliases(undefined, { trackId: 'A' });
    expect(out).toEqual({ trackId: 'A' });
  });

  it('first-declared alias wins on duplicate alias declarations', () => {
    // If two canonicals declare the same alias, the first one in
    // properties iteration order wins. This is a config-bug guardrail —
    // contract tests should catch the duplicate before it ships.
    const conflictSchema: ToolInputSchema = {
      type: 'object',
      properties: {
        a: { type: 'string', aliases: ['shared'] } as unknown as Record<string, unknown>,
        b: { type: 'string', aliases: ['shared'] } as unknown as Record<string, unknown>,
      },
      required: [] as string[],
    };
    const out = normalizeInputAliases(conflictSchema, { shared: 'X' });
    expect(out).toEqual({ a: 'X' }); // 'a' wins
  });

  it('ignores non-string entries in the aliases array', () => {
    const sloppySchema: ToolInputSchema = {
      type: 'object',
      properties: {
        canonical: { type: 'string', aliases: ['ok', 42, null, 'also-ok'] } as unknown as Record<string, unknown>,
      },
      required: [] as string[],
    };
    expect(normalizeInputAliases(sloppySchema, { ok: 'A' })).toEqual({ canonical: 'A' });
    expect(normalizeInputAliases(sloppySchema, { 'also-ok': 'B' })).toEqual({ canonical: 'B' });
    // Numeric/null aliases never matched anything — they're silently skipped.
  });

  describe('implicit case variants', () => {
    const camelSchema: ToolInputSchema = {
      type: 'object',
      properties: {
        trackId: { type: 'string' },
        presetPath: { type: 'string' },
        sceneId: { type: 'string' },
      },
      required: [] as string[],
    };

    it('accepts snake_case for camelCase canonicals', () => {
      expect(normalizeInputAliases(camelSchema, { track_id: 'A' })).toEqual({ trackId: 'A' });
      expect(normalizeInputAliases(camelSchema, { preset_path: '/p' })).toEqual({ presetPath: '/p' });
      expect(normalizeInputAliases(camelSchema, { scene_id: 's1' })).toEqual({ sceneId: 's1' });
    });

    it('accepts kebab-case for camelCase canonicals', () => {
      expect(normalizeInputAliases(camelSchema, { 'track-id': 'A' })).toEqual({ trackId: 'A' });
      expect(normalizeInputAliases(camelSchema, { 'preset-path': '/p' })).toEqual({ presetPath: '/p' });
    });

    it('explicit alias wins over implicit case variant on collision', () => {
      const schema: ToolInputSchema = {
        type: 'object',
        properties: {
          // Both `trackId` and `trackGuid` exist; if anyone aliases `track_id`
          // explicitly to `trackGuid`, that wins over the implicit
          // `track_id → trackId` case variant.
          trackId: { type: 'string' } as unknown as Record<string, unknown>,
          trackGuid: { type: 'string', aliases: ['track_id'] } as unknown as Record<string, unknown>,
        },
        required: [] as string[],
      };
      expect(normalizeInputAliases(schema, { track_id: 'X' })).toEqual({ trackGuid: 'X' });
    });

    it('does not generate variants for already-snake_case canonicals', () => {
      const snakeSchema: ToolInputSchema = {
        type: 'object',
        properties: {
          track_id: { type: 'string' },
          name: { type: 'string' },
        },
        required: [] as string[],
      };
      // Caller passes the canonical itself — pass-through, no rename.
      expect(normalizeInputAliases(snakeSchema, { track_id: 'A' })).toEqual({ track_id: 'A' });
      // No camelCase implicit alias is generated, so `trackId` stays
      // unrecognised (untagged → pass-through).
      expect(normalizeInputAliases(snakeSchema, { trackId: 'A' })).toEqual({ trackId: 'A' });
    });

    it('does not shadow a different canonical that already uses the variant name', () => {
      // Edge case: tool has BOTH `trackId` and `track_id` as separate
      // canonical properties. We never overwrite the existing canonical's
      // own meaning.
      const both: ToolInputSchema = {
        type: 'object',
        properties: {
          trackId: { type: 'string' },
          track_id: { type: 'string' },
        },
        required: [] as string[],
      };
      // `track_id` stays as itself (it IS a canonical), no implicit
      // alias to `trackId` is added.
      expect(normalizeInputAliases(both, { track_id: 'A' })).toEqual({ track_id: 'A' });
      expect(normalizeInputAliases(both, { trackId: 'B' })).toEqual({ trackId: 'B' });
    });
  });
});

describe('ToolRegistry.execute — alias normalization runs before handler', () => {
  beforeEach(() => {
    ToolRegistry.getInstance().clear();
  });

  it('renames `trackId` to `trackGuid` before the handler sees it', async () => {
    let received: Record<string, unknown> | null = null;
    const fakeTool: ToolDefinition = {
      name: 'fake_rack_set_instrument',
      description: 'test',
      inputSchema: {
        type: 'object',
        properties: {
          trackGuid: { type: 'string', aliases: ['trackId', 'track'] } as unknown as Record<string, unknown>,
          presetPath: { type: 'string' },
        },
        required: ['presetPath'],
      },
      async handler(params) {
        received = params;
        return { success: true, action: 'fake_rack_set_instrument', message: 'ok' };
      },
    };
    ToolRegistry.getInstance().register(fakeTool);

    const result = await ToolRegistry.getInstance().execute('fake_rack_set_instrument', {
      trackId: '1297',
      presetPath: '/p',
    });

    expect(result.success).toBe(true);
    expect(received).not.toBeNull();
    expect(received).toEqual({ trackGuid: '1297', presetPath: '/p' });
    // The agent's alias key never reaches the handler.
    expect(received).not.toHaveProperty('trackId');
  });

  it('runs alias normalization BEFORE the canonical-taxonomy gate', async () => {
    // Caller passes role=synth via an alias key. Even after rename,
    // the taxonomy validator should still fire on the canonical role.
    let handlerCalls = 0;
    const fakeTool: ToolDefinition = {
      name: 'fake_track_create_aliased',
      description: 'test',
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', canonical: 'instrument_type', aliases: ['instrumentType'] } as unknown as Record<string, unknown>,
        },
        required: ['role'],
      },
      async handler() {
        handlerCalls += 1;
        return { success: true, action: 'fake_track_create_aliased', message: 'ok' };
      },
    };
    ToolRegistry.getInstance().register(fakeTool);

    // Caller passes the alias `instrumentType` with a non-canonical value.
    // After rename → role='synth' → taxonomy gate rejects.
    const result = await ToolRegistry.getInstance().execute('fake_track_create_aliased', {
      instrumentType: 'synth',
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_taxonomy_token');
    expect(handlerCalls).toBe(0);
  });
});
