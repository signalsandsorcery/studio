/**
 * S-665 (D-499 headless parity): the generated `ui_*` command tools that have an effect run on core projects. Each one's
 * component handler ends in a main-side path (tool-core-classification.ts `UI_COMMAND_CORE_PATHS`); every such path is
 * served on a core project (the IPC write gate lets each channel through, the host-method ledger routes each method),
 * so the registry no longer refuses the tool there. Headless: through the registry on a fake core, each tool reaches
 * the command gateway with its command and args (the renderer performs it; here a recording gateway answers).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
const mockUserData: { dir: string } = { dir: os.tmpdir() };
jest.mock('../../../shared/paths', () => {
  const actual = jest.requireActual('../../../shared/paths') as Record<string, unknown>;
  return { ...actual, getConsistentUserDataPath: () => mockUserData.dir };
});

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import { CORE_UI_COMMANDS, toolNameForCommand } from '../../../shared/ui-commands/catalogue';
import { CommandGateway } from '../../services/command-gateway';
import { createAllUiTools, isViewOnly } from '../ui-command-tools';
import { UI_COMMAND_CORE_PATHS, classifyToolForCore } from '../tool-core-classification';
import { ToolRegistry } from '../../services/tool-registry';
import { IntentLog } from '../../services/intent-log';
import { coreIpcRefusal, shouldGateIpcChannel } from '../../services/project-write-gate';
import { classifyHostMethodForCore } from '../../services/plugin-host-core-classification';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';

/** Args that satisfy each command's schema. */
const ARGS: Readonly<Record<string, Record<string, unknown>>> = {
  ui_scene_select: { sceneId: IDS.chorus },
  ui_scene_create: {},
  ui_track_fader_set: { trackId: IDS.bass, value: 0.5 },
  ui_track_mute: { trackId: IDS.bass, muted: true },
  ui_track_solo: { trackId: IDS.bass, soloed: true },
  ui_panel_prompt_type: { panelId: '@signalsandsorcery/synth-generator', text: 'warm pad' },
  ui_panel_generate_click: { panelId: '@signalsandsorcery/synth-generator' },
  ui_deck_play: { deckId: 'loop-a' },
  ui_deck_stop: { deckId: 'loop-a' },
  ui_scene_play_toggle: { sceneId: IDS.verse, playing: true },
  ui_arrangement_play: {},
  ui_arrangement_stop: {},
  ui_arrangement_toggle: {},
  ui_transport_toggle: {},
};

const effectful = CORE_UI_COMMANDS.filter((d) => d.agent && !isViewOnly(d));

let gateway: CommandGateway;
const registry = ToolRegistry.getInstance();

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  mockUserData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 's665-'));
  IntentLog.resetForTests();
  gateway = CommandGateway.resetForTests();
  registry.clear();
  for (const t of createAllUiTools(() => gateway)) registry.register(t);
  installFakeCore(new FakeCore());
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  fs.rmSync(mockUserData.dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('names exactly the agent ui.* commands that have an effect (the view-only ones run already)', () => {
    expect(Object.keys(UI_COMMAND_CORE_PATHS).sort()).toEqual(effectful.map((d) => toolNameForCommand(d.id)).sort());
    expect(Object.keys(ARGS).sort()).toEqual(Object.keys(UI_COMMAND_CORE_PATHS).sort());
  });

  it('every agent ui_* tool runs on a core project', () => {
    for (const d of CORE_UI_COMMANDS.filter((c) => c.agent)) {
      const name = toolNameForCommand(d.id);
      expect([name, classifyToolForCore(name)]).toEqual([name, { core: 'native', route: 'as-is', why: 'machine' }]);
    }
  });

  it("each command's main-side path is served on a core project (gate and host-method ledger)", () => {
    for (const [tool, p] of Object.entries(UI_COMMAND_CORE_PATHS)) {
      expect([tool, (p.ipc?.length ?? 0) + (p.host?.length ?? 0) > 0 || p.dom === true]).toEqual([tool, true]);
      for (const ch of p.ipc ?? []) {
        // A gated channel (a write or a session change) that the gate lets through on a core project.
        expect([tool, ch, shouldGateIpcChannel(ch), coreIpcRefusal(ch)]).toEqual([tool, ch, true, null]);
      }
      for (const m of p.host ?? []) expect([tool, m, classifyHostMethodForCore(m).core === 'unsupported']).toEqual([tool, m, false]);
    }
  });
});

describe('headless, through the registry on a fake core', () => {
  it.each(Object.keys(ARGS))('%s reaches the command gateway (not refused)', async (tool) => {
    const d = effectful.find((c) => toolNameForCommand(c.id) === tool);
    expect(d).toBeDefined();
    const answer: OperationResult = { success: true, action: tool, message: 'performed' };
    const perform = jest.spyOn(gateway, 'perform').mockResolvedValue(answer);
    const r = await registry.execute(tool, { ...ARGS[tool], performance: 'instant' }, { provenance: 'agent' });
    expect(r).toMatchObject({ success: true, message: 'performed' });
    expect(perform).toHaveBeenCalledWith(d!.id, ARGS[tool], 'instant', { logsIntent: true });
  });

  it('with no window the reply is ui_unavailable in words, never the core refusal', async () => {
    const r = await registry.execute('ui_deck_play', { deckId: 'loop-a', performance: 'instant' }, { provenance: 'agent' });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).not.toMatch(/unsupported_in_core_project/);
    expect(r).toMatchObject({ remediation: { category: 'ui_unavailable' } });
  });
});
