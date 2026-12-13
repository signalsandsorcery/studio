/**
 * @jest-environment node
 *
 * S-390: every agent-facing ui.* command is a registry tool (`ui.scene.select` → `ui_scene_select`, CLI
 * `ui scene select`, deferred), whose handler performs the command through the CommandGateway with
 * `--performance` (default narrated); observation tools ui_view_state / ui_find / ui_screenshot are readOnly and
 * answer `ui_unavailable` headless; ui_screenshot captures the app window into a temp dir.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { CORE_UI_COMMANDS, cliCommandForCommand, toolNameForCommand } from '../../../shared/ui-commands/catalogue';
import { CommandGateway, type GatewayWindow } from '../../services/command-gateway';
import { createAllUiTools, createUiCommandTool, DEFAULT_UI_PERFORMANCE, isViewOnly } from '../ui-command-tools';
import { ToolRegistry } from '../../services/tool-registry';
import { IntentLog } from '../../services/intent-log';
import type { ToolDefinition } from '../../../shared/types/tool-registry.types';

let gateway: CommandGateway;
let tmp: string;

beforeEach(() => {
  gateway = CommandGateway.resetForTests();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 's390-shots-'));
  process.env.SAS_UI_SCREENSHOT_DIR = tmp;
});
afterEach(() => {
  delete process.env.SAS_UI_SCREENSHOT_DIR;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function tools(): ToolDefinition[] {
  return createAllUiTools(() => gateway);
}

describe('ui_* tools from the catalogue', () => {
  it('one deferred tool per agent command, named and CLI-mapped from its id', () => {
    const byName = new Map(tools().map((t) => [t.name, t]));
    for (const d of CORE_UI_COMMANDS.filter((c) => c.agent)) {
      const t = byName.get(toolNameForCommand(d.id));
      expect(t).toBeDefined();
      expect(t?.cli?.command).toBe(cliCommandForCommand(d.id));
      expect(t?.deferLoading).toBe(true);
      expect(t?.category).toBe('ui');
      expect(t?.emits).toBeUndefined(); // events come from the UI's own paths, never from the tool result
      expect(t?.readOnly === true).toBe(isViewOnly(d));
      const props = (t?.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties;
      expect(props.performance.enum).toEqual(['instant', 'narrated']);
    }
    expect(byName.get('ui_scene_select')?.cli?.command).toBe('ui scene select');
    expect(['ui_view_state', 'ui_find', 'ui_screenshot'].every((n) => byName.get(n)?.readOnly === true)).toBe(true);
  });

  it('passes only the schema args and the performance (default narrated) to the gateway', async () => {
    const perform = jest.spyOn(gateway, 'perform').mockResolvedValue({ success: true, action: 'ui_track_mute', message: 'ok' });
    const tool = createUiCommandTool(CORE_UI_COMMANDS.find((c) => c.id === 'ui.track.mute')!, () => gateway);
    await tool.handler({ trackId: 't1', muted: true, stray: 1 });
    expect(perform).toHaveBeenLastCalledWith('ui.track.mute', { trackId: 't1', muted: true }, DEFAULT_UI_PERFORMANCE, { logsIntent: true });
    await tool.handler({ trackId: 't1', performance: 'instant' });
    expect(perform).toHaveBeenLastCalledWith('ui.track.mute', { trackId: 't1' }, 'instant', { logsIntent: true });
    const bad = await tool.handler({ trackId: 't1', performance: 'slow' });
    expect(bad).toMatchObject({ success: false, remediation: { category: 'validation_failed' } });
    const view = createUiCommandTool(CORE_UI_COMMANDS.find((c) => c.id === 'ui.panel.open')!, () => gateway);
    await view.handler({ panelId: 'p' });
    expect(perform).toHaveBeenLastCalledWith('ui.panel.open', { panelId: 'p' }, DEFAULT_UI_PERFORMANCE, { logsIntent: false });
  });

  it('through the registry, headless: ui_unavailable; a mutating ui tool logs its intent, a view-only one does not', async () => {
    IntentLog.resetForTests();
    const registry = ToolRegistry.getInstance();
    for (const t of tools()) registry.register(t);
    try {
      const sel = await registry.execute('ui_scene_select', { sceneId: 's1', performance: 'narrated' }, { provenance: 'cli' });
      expect(sel).toMatchObject({ success: false, error: 'ui_unavailable', remediation: { category: 'ui_unavailable' } });
      const open = await registry.execute('ui_panel_open', { panelId: 'p' }, { provenance: 'cli' });
      expect(open.remediation?.category).toBe('ui_unavailable');
      const tools = IntentLog.getInstance().query({}).map((i) => i.tool);
      expect(tools).toContain('ui_scene_select');
      expect(tools).not.toContain('ui_panel_open');
      for (const name of ['ui_view_state', 'ui_screenshot']) {
        expect((await registry.execute(name, {})).remediation?.category).toBe('ui_unavailable');
      }
      expect((await registry.execute('ui_find', {})).remediation?.category).toBe('validation_failed');
    } finally {
      for (const t of tools()) registry.unregister(t.name);
    }
  });
});

describe('ui_screenshot', () => {
  it('captures the app window to a PNG under the temp dir', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const win: GatewayWindow & { webContents: GatewayWindow['webContents'] & { capturePage(): Promise<unknown> } } = {
      isDestroyed: () => false,
      webContents: {
        id: 1,
        send: () => undefined,
        capturePage: async () => ({ toPNG: () => png, getSize: () => ({ width: 640, height: 400 }), isEmpty: () => false }),
      },
    };
    gateway.setWindowProvider(() => win);
    const shot = tools().find((t) => t.name === 'ui_screenshot')!;
    const r = await shot.handler({});
    expect(r).toMatchObject({ success: true, changes: { width: 640, height: 400, bytes: png.length } });
    const file = (r.changes as { path: string }).path;
    expect(path.dirname(file)).toBe(tmp);
    expect(fs.readFileSync(file)).toEqual(png);
  });

  it('an empty capture and a window without capturePage are ui_unavailable', async () => {
    const shot = tools().find((t) => t.name === 'ui_screenshot')!;
    gateway.setWindowProvider(() => ({ isDestroyed: () => false, webContents: { id: 1, send: () => undefined } }));
    expect((await shot.handler({})).remediation?.category).toBe('ui_unavailable');
    gateway.setWindowProvider(() => ({
      isDestroyed: () => false,
      webContents: { id: 1, send: () => undefined, capturePage: async () => ({ toPNG: () => Buffer.alloc(0), getSize: () => ({ width: 0, height: 0 }), isEmpty: () => true }) } as GatewayWindow['webContents'],
    }));
    expect((await shot.handler({})).remediation?.category).toBe('ui_unavailable');
  });
});
