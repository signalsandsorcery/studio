/**
 * Unit tests for the AST extractor.
 *
 * Feeds synthetic TS sources to the walker and asserts:
 *   - direct calls to each helper produce the right `PrereqId[]`
 *   - the emitted graph file is sorted, deterministic, idempotent
 *   - tool definitions inside arrays are still detected
 */

import { extractFromSource, emitGraph } from '../generate-prereq-graph';

describe('extractFromSource', () => {
  it('detects requireProject in a single tool', () => {
    const src = `
      const x: any = {
        name: 'scene_create',
        async handler() {
          const check = requireProject('scene_create');
          if (!check.ok) return check.errorResult;
          return { success: true };
        },
      };
    `;
    const entries = extractFromSource('foo.ts', src);
    expect(entries).toHaveLength(1);
    expect(entries[0].toolName).toBe('scene_create');
    expect(entries[0].prereqs).toEqual(['project_bound']);
  });

  it('combines requireActiveScene + findTrackBySelector into the union chain', () => {
    const src = `
      export const tool = {
        name: 'dsl_play',
        async handler() {
          const a = requireActiveScene('dsl_play');
          if (!a.ok) return a.errorResult;
          const b = await findTrackBySelector('Bass', 'dsl_play');
          if (!b.ok) return b.errorResult;
        },
      };
    `;
    const entries = extractFromSource('foo.ts', src);
    expect(entries).toHaveLength(1);
    expect(entries[0].prereqs).toEqual(['project_bound', 'scene_active', 'track_exists']);
  });

  it('expands requireSceneHasTracks to the full chain', () => {
    const src = `
      export const tool = {
        name: 'play_scene',
        async handler() {
          const r = await requireSceneHasTracks('s', 'play_scene');
          if (!r.ok) return r.errorResult;
        },
      };
    `;
    const entries = extractFromSource('foo.ts', src);
    expect(entries[0].prereqs).toEqual(['project_bound', 'scene_active', 'track_exists']);
  });

  it('extracts every tool from an array of tool definitions', () => {
    const src = `
      export const tools = [
        {
          name: 'one',
          async handler() { requireProject('one'); }
        },
        {
          name: 'two',
          async handler() { findSceneBySelector('Verse', 'two'); }
        },
      ];
    `;
    const entries = extractFromSource('foo.ts', src);
    const byName = new Map(entries.map((e) => [e.toolName, e.prereqs]));
    expect(byName.get('one')).toEqual(['project_bound']);
    expect(byName.get('two')).toEqual(['project_bound', 'scene_exists']);
  });

  it('orders prereqs by canonical PREREQ_ORDER even when helpers are called in reverse', () => {
    const src = `
      export const tool = {
        name: 'mixed',
        async handler() {
          await findTrackBySelector('Bass', 'mixed');
          requireActiveScene('mixed');
          requireProject('mixed');
        },
      };
    `;
    const entries = extractFromSource('foo.ts', src);
    expect(entries[0].prereqs).toEqual(['project_bound', 'scene_active', 'track_exists']);
  });

  it('produces no entries for tools that do not call helpers', () => {
    const src = `
      export const tool = {
        name: 'no_prereq_tool',
        async handler() {
          return { success: true };
        },
      };
    `;
    expect(extractFromSource('foo.ts', src)).toHaveLength(0);
  });

  it('detects async helper variants (requireProjectAsync, requireActiveSceneAsync)', () => {
    const src = `
      export const tool = {
        name: 'async_tool',
        async handler() {
          const a = await requireProjectAsync('async_tool');
          if (!a.ok) return a.errorResult;
          const b = await requireActiveSceneAsync('async_tool');
          if (!b.ok) return b.errorResult;
        },
      };
    `;
    const entries = extractFromSource('foo.ts', src);
    expect(entries).toHaveLength(1);
    expect(entries[0].prereqs).toEqual(['project_bound', 'scene_active']);
  });
});

describe('emitGraph', () => {
  it('sorts entries by tool name', () => {
    const out = emitGraph([
      { toolName: 'zeta', prereqs: ['project_bound'], sourceFile: '/tmp/z.ts' },
      { toolName: 'alpha', prereqs: ['project_bound'], sourceFile: '/tmp/a.ts' },
    ]);
    const alphaIdx = out.indexOf('"alpha"');
    const zetaIdx = out.indexOf('"zeta"');
    expect(alphaIdx).toBeGreaterThan(0);
    expect(alphaIdx).toBeLessThan(zetaIdx);
  });

  it('is idempotent — same input produces byte-identical output', () => {
    const entries = [
      { toolName: 'b', prereqs: ['project_bound', 'scene_active'], sourceFile: '/tmp/b.ts' },
      { toolName: 'a', prereqs: ['project_bound'], sourceFile: '/tmp/a.ts' },
    ];
    expect(emitGraph(entries)).toBe(emitGraph(entries));
  });

  it('flags duplicate tool names with a comment', () => {
    const out = emitGraph([
      { toolName: 'dup', prereqs: ['project_bound'], sourceFile: '/tmp/x.ts' },
      { toolName: 'dup', prereqs: ['project_bound'], sourceFile: '/tmp/y.ts' },
    ]);
    expect(out).toContain('Duplicate tool names detected');
    expect(out).toContain('dup');
  });

  it('emits a header indicating the file is generated', () => {
    const out = emitGraph([]);
    expect(out).toContain('THIS FILE IS GENERATED');
    expect(out).toContain('npm run generate:prereq-graph');
  });
});
