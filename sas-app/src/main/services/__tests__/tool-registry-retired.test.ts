/** @jest-environment node */
import { afterEach, describe, expect, it } from '@jest/globals';
import { ToolRegistry } from '../tool-registry';
import { RETIRED_TOOLS } from '../../tools/tool-core-classification';

describe('calling a tool that was retired', () => {
  const registry = ToolRegistry.getInstance();
  afterEach(() => registry.clear());

  it.each(['sas_history_checkpoint', 'sas_history_undo', 'sas_history_prune', 'sas_history_delete'])('%s names the undo that works', async (name) => {
    const r = await registry.execute(name, { name: 'before' });
    expect(r).toMatchObject({ success: false, error: 'TOOL_RETIRED' });
    expect(r.message).toMatch(/user_undo and user_redo/);
  });
  it('no answer shows an internal number', async () => {
    for (const name of Object.keys(RETIRED_TOOLS)) {
      const r = await registry.execute(name, {});
      expect(r.error).toBe('TOOL_RETIRED');
      expect(r.message).not.toMatch(/\b[A-Z]-\d|#\d/);
    }
  });
  it.each(['no_such_tool', 'toString'])('%s stays an unknown tool', async (name) => {
    expect((await registry.execute(name, {})).message).toBe(`Unknown tool: ${name}`);
  });
});
