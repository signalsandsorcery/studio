/**
 * Progressive-disclosure spec.
 *
 * Tests BEFORE implementation. Behavior we want per Section 23.4:
 *
 *   - ToolDefinition gains `deferLoading?: boolean`.
 *   - ToolRegistry.listTools(opts?) returns only non-deferred tools by default.
 *   - listTools({ includeDeferred: true }) returns everything.
 *   - A new tool_search tool searches the FULL registry (deferred + core)
 *     by query and returns best matches — lets the agent discover
 *     deferred tools on demand.
 *   - Core (always-loaded) set is small: <= 10 tools.
 */

import { describe, it, expect, beforeEach } from '@jest/globals';
import { ToolRegistry } from '../tool-registry';
import type { ToolDefinition } from '../../../shared/types/tool-registry.types';

function makeTool(name: string, opts: Partial<ToolDefinition> & { deferLoading?: boolean } = {}): ToolDefinition {
  return {
    name,
    description: opts.description ?? `Description for ${name}`,
    inputSchema: opts.inputSchema ?? { type: 'object' },
    handler: opts.handler ?? (async () => ({ success: true, action: name, message: 'ok' })),
    deferLoading: opts.deferLoading,
  } as ToolDefinition;
}

describe('Progressive disclosure — deferLoading flag', () => {
  let registry: ToolRegistry;

  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();
  });

  it('listTools() excludes deferred tools by default', () => {
    registry.registerAll([
      makeTool('compose_scene'),
      makeTool('obscure_helper', { deferLoading: true }),
    ]);
    const infos = registry.listTools();
    const names = infos.map((t) => t.name);
    expect(names).toContain('compose_scene');
    expect(names).not.toContain('obscure_helper');
  });

  it('listTools({ includeDeferred: true }) returns every registered tool', () => {
    registry.registerAll([
      makeTool('compose_scene'),
      makeTool('obscure_helper', { deferLoading: true }),
      makeTool('another_deferred', { deferLoading: true }),
    ]);
    const infos = registry.listTools({ includeDeferred: true });
    const names = infos.map((t) => t.name);
    expect(names).toContain('compose_scene');
    expect(names).toContain('obscure_helper');
    expect(names).toContain('another_deferred');
    expect(infos).toHaveLength(3);
  });

  it('execute() still runs deferred tools when invoked by name', async () => {
    registry.register(
      makeTool('obscure_helper', {
        deferLoading: true,
        handler: async () => ({ success: true, action: 'obscure_helper', message: 'ran' }),
      })
    );
    const result = await registry.execute('obscure_helper', {});
    expect(result.success).toBe(true);
    expect(result.message).toBe('ran');
  });

  it('listTools reflects the deferLoading flag only on tools that declared it (not undefined = visible)', () => {
    registry.register(makeTool('plain'));
    const infos = registry.listTools();
    expect(infos.map((t) => t.name)).toContain('plain');
  });
});

describe('tool_search', () => {
  // tool_search is a registered tool, loaded from its own module. The tests
  // import the definition directly so they don't depend on register-all-tools.
  let registry: ToolRegistry;

  beforeEach(() => {
    registry = ToolRegistry.getInstance();
    registry.clear();

    // Register a sample registry for searching
    registry.registerAll([
      makeTool('compose_scene', { description: 'Create a scene with AI-generated tracks from a description' }),
      makeTool('export_audio', {
        deferLoading: true,
        description: 'Export the current scene or full arrangement as a WAV file to disk',
      }),
      makeTool('import_samples', {
        deferLoading: true,
        description: 'Import audio files from a directory into the sample library',
      }),
      makeTool('search_samples', {
        deferLoading: true,
        description: 'Search the sample library by BPM, key, category, or text query',
      }),
      makeTool('dsl_play', { description: 'Start playback of the current scene' }),
    ]);
  });

  it('is registered and callable via execute()', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const result = await registry.execute('tool_search', { query: 'export' });
    expect(result.success).toBe(true);
    expect(result.changes).toBeDefined();
    expect(Array.isArray(result.changes?.matches)).toBe(true);
  });

  it('searches BOTH core and deferred tools', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const result = await registry.execute('tool_search', { query: 'export' });
    const matches = result.changes?.matches as Array<{ name: string; score: number }>;
    // export_audio is a deferred tool; it MUST appear in search results
    expect(matches.map((m) => m.name)).toContain('export_audio');
  });

  it('matches by keyword in name', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const result = await registry.execute('tool_search', { query: 'sample' });
    const names = (result.changes?.matches as Array<{ name: string }>).map((m) => m.name);
    expect(names).toContain('import_samples');
    expect(names).toContain('search_samples');
  });

  it('matches by keyword in description', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const result = await registry.execute('tool_search', { query: 'wav' });
    const names = (result.changes?.matches as Array<{ name: string }>).map((m) => m.name);
    expect(names).toContain('export_audio');
  });

  it('ranks higher when the query matches the name than when only the description matches', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const result = await registry.execute('tool_search', { query: 'import' });
    const matches = result.changes?.matches as Array<{ name: string; score: number }>;
    // import_samples has 'import' in its name; compose_scene does not
    const importIdx = matches.findIndex((m) => m.name === 'import_samples');
    expect(importIdx).toBe(0);
  });

  it('limits results to `limit` param (default is reasonable)', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const result = await registry.execute('tool_search', { query: 's', limit: 2 });
    const matches = result.changes?.matches as Array<unknown>;
    expect(matches.length).toBeLessThanOrEqual(2);
  });

  it('returns empty matches with a suggestion when no tool matches', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const result = await registry.execute('tool_search', { query: 'xyzzyqqq' });
    expect(result.success).toBe(true);
    expect((result.changes?.matches as Array<unknown>).length).toBe(0);
    expect(result.suggestion).toBeDefined();
  });

  it('returns each match with name, description, and schema so the agent can invoke directly', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const result = await registry.execute('tool_search', { query: 'export' });
    const matches = result.changes?.matches as Array<{ name: string; description: string; inputSchema: unknown }>;
    expect(matches[0].name).toBe('export_audio');
    expect(matches[0].description).toContain('Export');
    expect(matches[0].inputSchema).toBeDefined();
  });

  it('requires a non-empty query — returns a clear error otherwise', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const result = await registry.execute('tool_search', { query: '' });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/query/i);
  });

  it('is case-insensitive', async () => {
    const { toolSearchDefinition } = await import('../tool-search');
    registry.register(toolSearchDefinition);

    const upper = await registry.execute('tool_search', { query: 'EXPORT' });
    const lower = await registry.execute('tool_search', { query: 'export' });
    expect((upper.changes?.matches as unknown[]).length).toBe(
      (lower.changes?.matches as unknown[]).length
    );
  });
});
