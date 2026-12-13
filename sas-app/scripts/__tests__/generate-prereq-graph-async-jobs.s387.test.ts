/**
 * S-387: the walker also lists tools whose definition starts an async job (TOOL_ASYNC_JOBS → the manifest's
 * `asyncJob`), including tools with no prereq helper at all, and leaves TOOL_PREREQUISITES unchanged for them.
 */
import { extractFromSource, emitGraph } from '../generate-prereq-graph';

describe('async-job detection (S-387)', () => {
  it('flags a tool that returns startAsyncJob(...) even without prereq helpers', () => {
    const src = `
      export const t = {
        name: 'render_thing',
        async handler() {
          return startAsyncJob({ toolName: 'render_thing' }, async () => ({ success: true }));
        },
      };
      export const u = { name: 'plain', async handler() { return { success: true }; } };
    `;
    const entries = extractFromSource('t.ts', src);
    expect(entries).toEqual([{ toolName: 'render_thing', prereqs: [], sourceFile: 't.ts', asyncJob: true }]);
    const out = emitGraph(entries);
    expect(out).toMatch(/TOOL_PREREQUISITES[^]*\{\n\};/);
    expect(out).toContain('export const TOOL_ASYNC_JOBS: ReadonlySet<string> = new Set([\n  "render_thing",\n]);');
  });

  it('keeps prereqs and adds the async flag together; startArrangementExport counts', () => {
    const src = `
      const tools = [
        { name: 'exp', async handler() { requireProject('exp'); return startArrangementExport('exp'); } },
        { name: 'sync', async handler() { requireProject('sync'); return { success: true }; } },
      ];
    `;
    const entries = extractFromSource('t.ts', src);
    expect(entries.find((e) => e.toolName === 'exp')).toMatchObject({ prereqs: ['project_bound'], asyncJob: true });
    expect(entries.find((e) => e.toolName === 'sync')?.asyncJob).toBeUndefined();
    const out = emitGraph(entries);
    expect(out).toContain('"exp": [\'project_bound\'],');
    expect(out).toContain('"sync": [\'project_bound\'],');
    expect(out).toContain('new Set([\n  "exp",\n]);');
  });
});

describe('declared manifest fields (S-591C)', () => {
  it('unions a literal prerequisites array with the helper calls, in canonical order, and counts manifestAsyncJob: true (not the asyncJob field)', () => {
    const src = `
      export const t = {
        name: 'gone_body',
        prerequisites: ['scene_exists', 'project_bound'],
        manifestAsyncJob: true,
        async handler() { requireProject('gone_body'); return { success: false }; },
      };
      export const u = { name: 'declared_only', prerequisites: ['track_exists'], async handler() { return { success: true }; } };
      export const v = { name: 'not_async', manifestAsyncJob: false, asyncJob: true, async handler() { return { success: true }; } };
    `;
    const entries = extractFromSource('t.ts', src);
    expect(entries).toEqual([
      { toolName: 'gone_body', prereqs: ['project_bound', 'scene_exists'], sourceFile: 't.ts', asyncJob: true },
      { toolName: 'declared_only', prereqs: ['track_exists'], sourceFile: 't.ts' },
    ]);
  });

  it('refuses an unknown declared prerequisite', () => {
    const src = `export const t = { name: 'typo', prerequisites: ['scene_exist'], async handler() { return { success: true }; } };`;
    expect(() => extractFromSource('t.ts', src)).toThrow(/unknown prerequisite/);
  });
});
