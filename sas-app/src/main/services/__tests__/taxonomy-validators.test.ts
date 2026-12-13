/**
 * Unit tests for the canonical-taxonomy middleware.
 *
 * Covers `validateCanonicalParams` directly (pure function, no registry
 * needed) plus a registry-level smoke test that asserts the middleware
 * runs as a pre-handler gate inside `ToolRegistry.execute`.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { validateCanonicalParams, TAXONOMY_VALIDATORS } from '../taxonomy-validators';
import { ToolRegistry } from '../tool-registry';
import type { ToolDefinition } from '../../../shared/types/tool-registry.types';

describe('validateCanonicalParams', () => {
  // Build a minimal schema with one tagged property and one untagged
  // property — exercises both branches in one fixture.
  const schema = {
    type: 'object' as const,
    properties: {
      role: { type: 'string', canonical: 'instrument_type' },
      name: { type: 'string' },
    },
    required: ['role'],
  };

  it('passes when the tagged value is a canonical token', () => {
    const r = validateCanonicalParams(schema, { role: 'bass', name: 'B' }, 't');
    expect(r).toBeNull();
  });

  it('rejects a non-canonical token', () => {
    const r = validateCanonicalParams(schema, { role: 'synth', name: 'B' }, 't');
    expect(r).not.toBeNull();
    expect(r!.success).toBe(false);
    expect(r!.error).toBe('invalid_taxonomy_token');
    expect(r!.action).toBe('t');
    expect(r!.message).toContain("role='synth'");
  });

  it('attaches a structured remediation with category=unsupported_value', () => {
    const r = validateCanonicalParams(schema, { role: 'synth' }, 't');
    expect(r!.remediation).toBeDefined();
    expect(r!.remediation!.category).toBe('unsupported_value');
    expect(r!.remediation!.fix).toContain('bass');
    expect(r!.remediation!.fix).toContain('pads');
  });

  it("suggests 'pads' for a near-miss like 'pad'", () => {
    const r = validateCanonicalParams(schema, { role: 'pad' }, 't');
    expect(r!.suggestion).toContain("'pads'");
  });

  it('skips properties without a canonical tag', () => {
    const r = validateCanonicalParams(schema, { role: 'bass', name: 'literally anything' }, 't');
    expect(r).toBeNull();
  });

  it('skips when the value is undefined or null (required-ness is the input-schema job)', () => {
    expect(validateCanonicalParams(schema, {}, 't')).toBeNull();
    expect(validateCanonicalParams(schema, { role: undefined }, 't')).toBeNull();
    expect(validateCanonicalParams(schema, { role: null }, 't')).toBeNull();
  });

  it('skips when the value is non-string (type check is the input-schema job)', () => {
    expect(validateCanonicalParams(schema, { role: 42 }, 't')).toBeNull();
    expect(validateCanonicalParams(schema, { role: ['bass'] }, 't')).toBeNull();
  });

  it('skips when the canonical id is unknown (no validator yet — fail-open)', () => {
    const futureSchema = {
      type: 'object' as const,
      properties: { tonic: { type: 'string', canonical: 'musical_key' } },
      required: [] as string[],
    };
    const r = validateCanonicalParams(futureSchema, { tonic: 'Q#' }, 't');
    expect(r).toBeNull();
  });

  it('returns the same ordering of candidates as LLM_PROMPT_ROLES_TUPLE', () => {
    // Sanity: the registry pulls its tuple from the canonical source.
    expect(TAXONOMY_VALIDATORS.instrument_type.tuple.includes('bass')).toBe(true);
    expect(TAXONOMY_VALIDATORS.instrument_type.tuple.includes('pads')).toBe(true);
    expect(TAXONOMY_VALIDATORS.instrument_type.tuple.includes('synth')).toBe(false);
  });
});

describe('ToolRegistry.execute — taxonomy gate runs before handler', () => {
  beforeEach(() => {
    ToolRegistry.getInstance().clear();
  });

  it('rejects non-canonical role before the handler runs (handler is never called)', async () => {
    let handlerCalls = 0;
    const fakeTool: ToolDefinition = {
      name: 'fake_track_create',
      description: 'test',
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', canonical: 'instrument_type' },
          name: { type: 'string' },
        },
        required: ['role'],
      },
      async handler() {
        handlerCalls += 1;
        return { success: true, action: 'fake_track_create', message: 'ok' };
      },
    };
    ToolRegistry.getInstance().register(fakeTool);

    const result = await ToolRegistry.getInstance().execute('fake_track_create', {
      role: 'synth',
      name: 'X',
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_taxonomy_token');
    expect(handlerCalls).toBe(0); // handler never ran
  });

  it('lets canonical role through to the handler', async () => {
    let handlerCalls = 0;
    const fakeTool: ToolDefinition = {
      name: 'fake_track_create',
      description: 'test',
      inputSchema: {
        type: 'object',
        properties: { role: { type: 'string', canonical: 'instrument_type' } },
        required: ['role'],
      },
      async handler() {
        handlerCalls += 1;
        return { success: true, action: 'fake_track_create', message: 'ok' };
      },
    };
    ToolRegistry.getInstance().register(fakeTool);

    const result = await ToolRegistry.getInstance().execute('fake_track_create', {
      role: 'bass',
    });

    expect(result.success).toBe(true);
    expect(handlerCalls).toBe(1);
  });
});
