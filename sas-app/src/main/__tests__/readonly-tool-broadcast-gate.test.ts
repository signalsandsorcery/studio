/**
 * Read-only tools must NOT fire the `mutations:tool-executed` broadcast.
 *
 * `mutations:tool-executed` means "state changed — reload your view". A
 * read-only execute (status probe, list, inspect) that broadcasts forces a
 * full renderer reload + plugin re-adoption + no-op engine writes + project
 * saves; polled read-only tools (ArrangerPanel's 60s `arranger_status`)
 * turned that into a permanent once-a-minute cascade (2026-08-14 lag
 * investigation). The gate: `ToolDefinition.readOnly` consulted via
 * `ToolRegistry.isReadOnly()` at every broadcast site.
 */
import { ToolRegistry } from '../services/tool-registry';
import type { ToolDefinition } from '../../shared/types/tool-registry.types';

const okHandler = async (): Promise<{ success: true; action: string; message: string }> => ({
  success: true,
  action: 'test',
  message: 'ok',
});

function mkTool(overrides: Partial<ToolDefinition> & { name: string }): ToolDefinition {
  return {
    description: 'test tool',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: okHandler as ToolDefinition['handler'],
    ...overrides,
  };
}

describe('ToolRegistry.isReadOnly', () => {
  it('returns true only for tools registered with readOnly: true', () => {
    const registry = ToolRegistry.getInstance();
    registry.register(mkTool({ name: '__test_readonly_probe', readOnly: true }));
    registry.register(mkTool({ name: '__test_mutating_probe' }));

    expect(registry.isReadOnly('__test_readonly_probe')).toBe(true);
    expect(registry.isReadOnly('__test_mutating_probe')).toBe(false);
    // Unknown tools default to false — the conservative path broadcasts.
    expect(registry.isReadOnly('__no_such_tool')).toBe(false);
  });

  it('rejects the readOnly + emits contradiction at registration', () => {
    const registry = ToolRegistry.getInstance();
    expect(() =>
      registry.register(
        mkTool({
          name: '__test_contradiction',
          readOnly: true,
          emits: ['scene:created'],
        })
      )
    ).toThrow(/readOnly.*emits/);
  });
});

describe('registered read-only declarations', () => {
  it('arranger_status is declared readOnly (the 60s ArrangerPanel poll)', async () => {
    // Register the real arranger tools into the singleton, then assert the
    // declaration — protects against the flag being dropped in a refactor.
    const { arrangerTools } = await import('../tools/arranger-tools');
    const registry = ToolRegistry.getInstance();
    registry.registerAll(arrangerTools);
    expect(registry.isReadOnly('arranger_status')).toBe(true);
  });

  it('every registered readOnly tool declares no domain events', () => {
    const registry = ToolRegistry.getInstance();
    for (const info of registry.listTools({ includeDeferred: true })) {
      const def = registry.get(info.name);
      if (def?.readOnly === true) {
        expect(def.emits === undefined || def.emits.length === 0).toBe(true);
      }
    }
  });
});
