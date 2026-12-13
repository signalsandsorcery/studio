/**
 * S-389 follow-up (mgmt): tools that record only derived data declare `uiReload: false` — still mutations (logged as
 * intents, announced on SSE) but they never fire the renderer's legacy `mutations:tool-executed` full reload. The
 * judge's tools (sas_measure, sas_verify_outcome) declare it, so an agent measuring in a loop never remounts panels.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ToolRegistry } from '../services/tool-registry';
import type { ToolDefinition } from '../../shared/types/tool-registry.types';

function mkTool(overrides: Partial<ToolDefinition> & { name: string }): ToolDefinition {
  return {
    description: 'test tool',
    inputSchema: { type: 'object', properties: {}, required: [] },
    handler: async () => ({ success: true, action: overrides.name, message: 'ok' }),
    ...overrides,
  };
}

describe('ToolRegistry.reloadsUi (S-389 follow-up)', () => {
  it('reloads for ordinary mutations and unknown names; not for readOnly or uiReload:false', () => {
    const registry = ToolRegistry.getInstance();
    registry.register(mkTool({ name: '__ui_reload_mutating' }));
    registry.register(mkTool({ name: '__ui_reload_readonly', readOnly: true }));
    registry.register(mkTool({ name: '__ui_reload_derived', uiReload: false }));
    expect(registry.reloadsUi('__ui_reload_mutating')).toBe(true);
    expect(registry.reloadsUi('__no_such_tool')).toBe(true);
    expect(registry.reloadsUi('__ui_reload_readonly')).toBe(false);
    expect(registry.reloadsUi('__ui_reload_derived')).toBe(false);
    // uiReload:false is NOT readOnly: the call is still a mutation (intent + SSE).
    expect(registry.isReadOnly('__ui_reload_derived')).toBe(false);
  });

  it('every renderer-reload broadcast site consults reloadsUi', () => {
    const root = path.resolve(__dirname, '..');
    for (const rel of ['api-server.ts', 'services/plugin-host-mixins/host-services.ts', 'ipc-handlers/tools-mcp.ts']) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      expect({ rel, gated: /reloadsUi\(/.test(src) }).toEqual({ rel, gated: true });
    }
  });

  it('sas_measure and sas_verify_outcome declare uiReload: false and stay non-readOnly', async () => {
    const { sas_measure, sas_verify_outcome } = await import('../tools/measurement-tools');
    for (const t of [sas_measure, sas_verify_outcome]) {
      expect({ name: t.name, uiReload: t.uiReload, readOnly: t.readOnly === true }).toEqual({ name: t.name, uiReload: false, readOnly: false });
    }
  });
});
