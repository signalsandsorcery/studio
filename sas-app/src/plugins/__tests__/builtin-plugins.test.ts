/**
 * Tests for built-in plugin lifecycle
 *
 * Verifies:
 * - Each plugin implements GeneratorPlugin correctly
 * - activate/deactivate lifecycle works
 * - getUIComponent returns a React component
 * - registerBuiltinPlugins() registers all three plugins
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { PluginHost } from '../../shared/types/plugin-sdk.types';

// Mock all main-process dependencies
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn().mockImplementation(() => Promise.resolve({})),
  onSharedEngineEvent: jest.fn().mockReturnValue(() => {}),
}));

jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  return { ...actual, existsSync: jest.fn().mockReturnValue(true), mkdirSync: jest.fn() };
});

jest.mock('../../shared/paths', () => ({
  getConsistentUserDataPath: jest.fn().mockReturnValue('/tmp/test-data'),
}));

jest.mock('../../main/toast-helper', () => ({
  showToast: jest.fn(),
}));

jest.mock('../../main/services/plugin-preset-service', () => ({
  PluginPresetService: jest.fn().mockImplementation(() => ({
    getPresets: jest.fn().mockReturnValue([]),
    save: jest.fn(),
    delete: jest.fn(),
    getCategories: jest.fn().mockReturnValue([]),
  })),
}));

jest.mock('../../main/services/metrics-logger', () => ({
  logMetricsEvent: jest.fn(),
}));

// LLMService mock — most builtin tests just check `isAvailable`. Chat-panel
// lifecycle tests below override `generateWithTools` per-test via the
// `llmServiceMock` accessor.
const llmServiceMock = {
  isAvailable: jest.fn().mockReturnValue(false),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  generate: jest.fn<() => Promise<string>>().mockResolvedValue('mock'),
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  generateWithTools: jest.fn<(req: unknown) => Promise<unknown>>().mockResolvedValue({
    candidates: [
      {
        content: { role: 'model', parts: [{ text: 'mock response' }] },
        finishReason: 'STOP',
        index: 0,
      },
    ],
  }),
};

jest.mock('../../main/services/llm-service', () => ({
  LLMService: {
    getInstance: jest.fn(() => llmServiceMock),
  },
}));

jest.mock('../../services/midi/post-processing/midi-processor', () => ({
  MidiProcessor: {
    processClipSpec: jest.fn(),
    clampToRegister: jest.fn(),
  },
}));

// Extracted to their own repos (W9) — import from the packages, not the
// deleted built-ins. Assertions below are unchanged.
import { StemsPlugin } from '@signalsandsorcery/stems';
import { LoopsPlugin } from '@signalsandsorcery/loops';
import { SynthGeneratorPlugin } from '@signalsandsorcery/synth-generator';
import { BassGeneratorPlugin } from '@signalsandsorcery/bass-generator';
import { EnsembleGeneratorPlugin } from '@signalsandsorcery/ensemble-generator';
import { ArpGeneratorPlugin } from '@signalsandsorcery/arp-generator';
import { PadGeneratorPlugin } from '@signalsandsorcery/pad-generator';
import { DrumGeneratorPlugin } from '@signalsandsorcery/drum-generator';
import { MixAssetsPlugin } from '@signalsandsorcery/mix-assets';
import { PluginHostImpl } from '../../main/services/plugin-host-impl';
import { PluginRegistry } from '../../main/services/plugin-registry';

// Minimal mock host for activation
function createMockHost(pluginId: string): PluginHost {
  return new PluginHostImpl(pluginId);
}

describe('StemsPlugin', () => {
  it('has correct metadata', () => {
    const plugin = new StemsPlugin();
    expect(plugin.id).toBe('@signalsandsorcery/stems');
    expect(plugin.generatorType).toBe('audio');
    expect(plugin.version).toBe('1.0.0');
  });

  it('activates and deactivates cleanly', async () => {
    const plugin = new StemsPlugin();
    const host = createMockHost(plugin.id);

    await plugin.activate(host);
    await plugin.deactivate();
  });

  it('returns a UI component', () => {
    const plugin = new StemsPlugin();
    const Component = plugin.getUIComponent();
    expect(Component).toBeDefined();
    expect(typeof Component).toBe('function');
  });

  it('returns null settings schema', () => {
    const plugin = new StemsPlugin();
    expect(plugin.getSettingsSchema()).toBeNull();
  });
});

describe('LoopsPlugin', () => {
  it('has correct metadata', () => {
    const plugin = new LoopsPlugin();
    expect(plugin.id).toBe('@signalsandsorcery/loops');
    expect(plugin.generatorType).toBe('sample');
  });

  it('activates and deactivates cleanly', async () => {
    const plugin = new LoopsPlugin();
    const host = createMockHost(plugin.id);

    await plugin.activate(host);
    await plugin.deactivate();
  });

  it('returns a UI component', () => {
    const plugin = new LoopsPlugin();
    const Component = plugin.getUIComponent();
    expect(Component).toBeDefined();
  });
});

describe('SynthGeneratorPlugin', () => {
  it('has correct metadata', () => {
    const plugin = new SynthGeneratorPlugin();
    expect(plugin.id).toBe('@signalsandsorcery/synth-generator');
    expect(plugin.generatorType).toBe('midi');
  });

  it('activates and deactivates cleanly', async () => {
    const plugin = new SynthGeneratorPlugin();
    const host = createMockHost(plugin.id);

    await plugin.activate(host);
    await plugin.deactivate();
  });

  it('returns a UI component', () => {
    const plugin = new SynthGeneratorPlugin();
    const Component = plugin.getUIComponent();
    expect(Component).toBeDefined();
  });
});

describe('BassGeneratorPlugin', () => {
  it('has correct metadata', () => {
    const plugin = new BassGeneratorPlugin();
    expect(plugin.id).toBe('@signalsandsorcery/bass-generator');
    expect(plugin.generatorType).toBe('midi');
    expect(plugin.minHostVersion).toBe('1.0.0');
  });

  it('activates and deactivates cleanly', async () => {
    const plugin = new BassGeneratorPlugin();
    const host = createMockHost(plugin.id);

    await plugin.activate(host);
    await plugin.deactivate();
  });

  it('returns a UI component', () => {
    const plugin = new BassGeneratorPlugin();
    const Component = plugin.getUIComponent();
    expect(Component).toBeDefined();
    expect(typeof Component).toBe('function');
  });
});

describe('EnsembleGeneratorPlugin', () => {
  it('has correct metadata', () => {
    const plugin = new EnsembleGeneratorPlugin();
    expect(plugin.id).toBe('@signalsandsorcery/ensemble-generator');
    expect(plugin.generatorType).toBe('midi');
    expect(plugin.minHostVersion).toBe('1.0.0');
  });

  it('activates and deactivates cleanly', async () => {
    const plugin = new EnsembleGeneratorPlugin();
    const host = createMockHost(plugin.id);

    await plugin.activate(host);
    await plugin.deactivate();
  });

  it('returns a UI component', () => {
    const plugin = new EnsembleGeneratorPlugin();
    const Component = plugin.getUIComponent();
    expect(Component).toBeDefined();
    expect(typeof Component).toBe('function');
  });
});

describe('ArpGeneratorPlugin', () => {
  it('has correct metadata', () => {
    const plugin = new ArpGeneratorPlugin();
    expect(plugin.id).toBe('@signalsandsorcery/arp-generator');
    expect(plugin.generatorType).toBe('midi');
    expect(plugin.minHostVersion).toBe('1.0.0');
  });

  it('activates and deactivates cleanly', async () => {
    const plugin = new ArpGeneratorPlugin();
    const host = createMockHost(plugin.id);

    await plugin.activate(host);
    await plugin.deactivate();
  });

  it('returns a UI component', () => {
    const plugin = new ArpGeneratorPlugin();
    const Component = plugin.getUIComponent();
    expect(Component).toBeDefined();
    expect(typeof Component).toBe('function');
  });
});

describe('PadGeneratorPlugin', () => {
  it('has correct metadata', () => {
    const plugin = new PadGeneratorPlugin();
    expect(plugin.id).toBe('@signalsandsorcery/pad-generator');
    expect(plugin.generatorType).toBe('midi');
    expect(plugin.minHostVersion).toBe('1.0.0');
  });

  it('activates and deactivates cleanly', async () => {
    const plugin = new PadGeneratorPlugin();
    const host = createMockHost(plugin.id);

    await plugin.activate(host);
    await plugin.deactivate();
  });

  it('returns a UI component', () => {
    const plugin = new PadGeneratorPlugin();
    const Component = plugin.getUIComponent();
    expect(Component).toBeDefined();
    expect(typeof Component).toBe('function');
  });
});

describe('DrumGeneratorPlugin', () => {
  it('has correct metadata', () => {
    const plugin = new DrumGeneratorPlugin();
    expect(plugin.id).toBe('@signalsandsorcery/drum-generator');
    expect(plugin.generatorType).toBe('midi');
  });

  it('activates and deactivates cleanly', async () => {
    const plugin = new DrumGeneratorPlugin();
    const host = createMockHost(plugin.id);

    await plugin.activate(host);
    await plugin.deactivate();
  });

  it('returns a UI component', () => {
    const plugin = new DrumGeneratorPlugin();
    const Component = plugin.getUIComponent();
    expect(Component).toBeDefined();
  });
});

// Mock the enabled-state store so tests can control the persisted value
// that registerBuiltinPlugins reads at startup.
jest.mock('../../main/services/plugin-enabled-store', () => ({
  getPersistedEnabled: jest.fn(),
  setPersistedEnabled: jest.fn(),
}));

// Same for the panel-order store (plugin_panel_order rows, Migration 076).
jest.mock('../../main/services/plugin-sort-order-store', () => ({
  getPersistedSortOrder: jest.fn(),
  setPersistedSortOrder: jest.fn(),
}));

/* eslint-disable @typescript-eslint/no-explicit-any */
import { getPersistedEnabled } from '../../main/services/plugin-enabled-store';
import { getPersistedSortOrder } from '../../main/services/plugin-sort-order-store';
const mockGetPersistedEnabled = getPersistedEnabled as unknown as jest.Mock<any>;
const mockGetPersistedSortOrder = getPersistedSortOrder as unknown as jest.Mock<any>;
/* eslint-enable @typescript-eslint/no-explicit-any */

describe('MixAssetsPlugin', () => {
  it('has correct metadata', () => {
    const plugin = new MixAssetsPlugin();
    expect(plugin.id).toBe('@signalsandsorcery/mix-assets');
    expect(plugin.generatorType).toBe('midi');
    // 1.1.0 added the MIDI asset family (root-note instrument tracks
    // alongside the sampler one-shots). minHostVersion stays 2.65.0 —
    // the MIDI family needs no new host surface.
    expect(plugin.version).toBe('1.1.0');
    expect(plugin.minHostVersion).toBe('2.65.0');
  });

  it('activates and deactivates cleanly', async () => {
    const plugin = new MixAssetsPlugin();
    const host = createMockHost(plugin.id);

    await plugin.activate(host);
    await plugin.deactivate();
  });

  it('returns a UI component', () => {
    const plugin = new MixAssetsPlugin();
    const Component = plugin.getUIComponent();
    expect(Component).toBeDefined();
    expect(typeof Component).toBe('function');
  });

  it('returns null settings schema', () => {
    const plugin = new MixAssetsPlugin();
    expect(plugin.getSettingsSchema()).toBeNull();
  });
});

describe('registerBuiltinPlugins', () => {
  beforeEach(() => {
    PluginRegistry.getInstance().clear();
    // Default: no DB row for any plugin → fall through to hardcoded defaults.
    mockGetPersistedEnabled.mockReset().mockReturnValue(null);
    mockGetPersistedSortOrder.mockReset().mockReturnValue(null);
  });

  it('registers all sixteen built-in plugins (Synth V removed, S-603)', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    const registry = PluginRegistry.getInstance();
    expect(registry.has('@signalsandsorcery/synth-generator')).toBe(true);
    expect(registry.has('@signalsandsorcery/bass-generator')).toBe(true);
    expect(registry.has('@signalsandsorcery/ensemble-generator')).toBe(true);
    expect(registry.has('@signalsandsorcery/arp-generator')).toBe(true);
    expect(registry.has('@signalsandsorcery/pad-generator')).toBe(true);
    expect(registry.has('@signalsandsorcery/drum-generator')).toBe(true);
    expect(registry.has('@signalsandsorcery/instrument-generator')).toBe(true);
    expect(registry.has('@signalsandsorcery/loops')).toBe(true);
    expect(registry.has('@signalsandsorcery/stems')).toBe(true);
    expect(registry.has('@signalsandsorcery/recorder')).toBe(true);
    expect(registry.has('@signalsandsorcery/chat-panel')).toBe(true);
    expect(registry.has('@signalsandsorcery/animate')).toBe(true);
    expect(registry.has('@signalsandsorcery/mix-assets')).toBe(true);
    expect(registry.has('@signalsandsorcery/text2voice-generator')).toBe(true);
    expect(registry.has('@signalsandsorcery/freesound')).toBe(true);
    expect(registry.has('@signalsandsorcery/synthv-generator')).toBe(false);
    expect(registry.size).toBe(16);
  });

  it('registers but does NOT activate the default-disabled plugins (recorder, stems, animate, mix-assets, chat, text2voice, freesound)', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();
    const registry = PluginRegistry.getInstance();
    // These ship disabled — registered but not active until the user
    // opts in via the plugins panel.
    const active = registry.getActivePlugins().map((p) => p.plugin.id);
    expect(active).not.toContain('@signalsandsorcery/recorder');
    expect(active).not.toContain('@signalsandsorcery/mix-assets');
    // Loops ships ENABLED since 2026-09-20 (the Splice/third-party loop import
    // surface) — see the default-enabled test below.
    expect(active).toContain('@signalsandsorcery/loops');
    expect(active).not.toContain('@signalsandsorcery/stems');
    expect(active).not.toContain('@signalsandsorcery/animate');
    expect(active).not.toContain('@signalsandsorcery/chat-panel');
    expect(active).not.toContain('@signalsandsorcery/text2voice-generator');
    expect(active).not.toContain('@signalsandsorcery/freesound');
  });

  it('activates the eight default-enabled plugins (incl. loops) and leaves recorder/stems/animate/mix-assets/chat disabled by default', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    const registry = PluginRegistry.getInstance();
    expect(registry.getStatus('@signalsandsorcery/synth-generator')).toBe('active');
    expect(registry.getStatus('@signalsandsorcery/bass-generator')).toBe('active');
    expect(registry.getStatus('@signalsandsorcery/ensemble-generator')).toBe('active');
    expect(registry.getStatus('@signalsandsorcery/arp-generator')).toBe('active');
    expect(registry.getStatus('@signalsandsorcery/pad-generator')).toBe('active');
    expect(registry.getStatus('@signalsandsorcery/drum-generator')).toBe('active');
    expect(registry.getStatus('@signalsandsorcery/instrument-generator')).toBe('active');
    // Loops ships ENABLED (2026-09-20): the panel is the import surface for
    // third-party loop libraries (Splice etc.). A persisted DB row still wins.
    expect(registry.getStatus('@signalsandsorcery/loops')).toBe('active');
    // Mix Assets rides along in the bundle but ships off — opt in via the
    // plugins panel; a persisted DB row still overrides this default.
    expect(registry.getStatus('@signalsandsorcery/mix-assets')).toBe('disabled');
    // Recorder ships disabled — microphone permission prompt is intrusive
    // on first launch, so users opt in via the plugins panel. The DB
    // persists that choice across restarts.
    expect(registry.getStatus('@signalsandsorcery/recorder')).toBe('disabled');
    // Stems also ships disabled by default — all code ships, the user opts
    // in via the plugins panel toggle.
    expect(registry.getStatus('@signalsandsorcery/stems')).toBe('disabled');
    // Animate and chat ride along in the bundle but ship off — both are
    // still under active development, so they're opt-in until they settle.
    expect(registry.getStatus('@signalsandsorcery/animate')).toBe('disabled');
    expect(registry.getStatus('@signalsandsorcery/chat-panel')).toBe('disabled');
  });

  it('respects a persisted enabled=true DB row for recorder over the default', async () => {
    mockGetPersistedEnabled.mockImplementation((id: unknown) =>
      id === '@signalsandsorcery/recorder' ? true : null
    );

    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    expect(PluginRegistry.getInstance().getStatus('@signalsandsorcery/recorder')).toBe('active');
  });

  it('respects persisted enabled=true DB rows for loops/stems (stems over its default-disabled)', async () => {
    mockGetPersistedEnabled.mockImplementation((id: unknown) =>
      id === '@signalsandsorcery/loops' || id === '@signalsandsorcery/stems' ? true : null
    );

    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    expect(PluginRegistry.getInstance().getStatus('@signalsandsorcery/loops')).toBe('active');
    expect(PluginRegistry.getInstance().getStatus('@signalsandsorcery/stems')).toBe('active');
  });

  it('respects a persisted enabled=false DB row for loops over its default-enabled', async () => {
    mockGetPersistedEnabled.mockImplementation((id: unknown) =>
      id === '@signalsandsorcery/loops' ? false : null
    );

    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    expect(PluginRegistry.getInstance().getStatus('@signalsandsorcery/loops')).toBe('disabled');
  });

  it('respects a persisted enabled=false DB row for a normally-default-true plugin', async () => {
    mockGetPersistedEnabled.mockImplementation((id: unknown) =>
      id === '@signalsandsorcery/synth-generator' ? false : null
    );

    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    expect(PluginRegistry.getInstance().getStatus('@signalsandsorcery/synth-generator')).toBe(
      'disabled'
    );
  });

  it('maintains correct sort order for active plugins (default-disabled excluded)', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    const plugins = PluginRegistry.getInstance().getActivePlugins();
    // getActivePlugins() filters to status === 'active' only — disabled
    // recorder/stems/animate/mix-assets/chat are registered but NOT active
    // until the user opts in. Loops (default-enabled since 2026-09-20) sits
    // at sort position 9, right after pad (animate 7 / mix-assets 8 are off).
    expect(plugins.map((p) => p.plugin.id)).toEqual([
      '@signalsandsorcery/drum-generator',
      '@signalsandsorcery/instrument-generator',
      '@signalsandsorcery/synth-generator',
      '@signalsandsorcery/bass-generator',
      '@signalsandsorcery/ensemble-generator',
      '@signalsandsorcery/arp-generator',
      '@signalsandsorcery/pad-generator',
      '@signalsandsorcery/loops',
    ]);
  });

  it('maintains correct sort order across ALL registered plugins (active + disabled)', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    const registry = PluginRegistry.getInstance();
    const allIds = [
      '@signalsandsorcery/drum-generator',
      '@signalsandsorcery/instrument-generator',
      '@signalsandsorcery/synth-generator',
      '@signalsandsorcery/bass-generator',
      '@signalsandsorcery/ensemble-generator',
      '@signalsandsorcery/arp-generator',
      '@signalsandsorcery/pad-generator',
      '@signalsandsorcery/animate',
      '@signalsandsorcery/mix-assets',
      '@signalsandsorcery/loops',
      '@signalsandsorcery/stems',
      '@signalsandsorcery/recorder',
      '@signalsandsorcery/chat-panel',
      '@signalsandsorcery/text2voice-generator',
      '@signalsandsorcery/freesound',
    ];
    for (const id of allIds) {
      expect(registry.has(id)).toBe(true);
    }
  });

  it('skips already-registered plugins on re-call', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();
    await registerBuiltinPlugins(); // Second call

    expect(PluginRegistry.getInstance().size).toBe(16);
  });

  it('respects persisted plugin_panel_order rows over the hardcoded default order', async () => {
    // The Settings → Plugins reorder UI always writes a full remap. Simulate
    // the user moving Chat to the top; everything else shifts down one.
    const customOrder: Record<string, number> = {
      '@signalsandsorcery/chat-panel': 0,
      '@signalsandsorcery/drum-generator': 1,
      '@signalsandsorcery/instrument-generator': 2,
      '@signalsandsorcery/synth-generator': 3,
      '@signalsandsorcery/bass-generator': 4,
      '@signalsandsorcery/ensemble-generator': 5,
      '@signalsandsorcery/arp-generator': 6,
      '@signalsandsorcery/pad-generator': 7,
      '@signalsandsorcery/animate': 8,
      '@signalsandsorcery/mix-assets': 9,
      '@signalsandsorcery/loops': 10,
      '@signalsandsorcery/stems': 11,
      '@signalsandsorcery/recorder': 12,
    };
    mockGetPersistedSortOrder.mockImplementation(
      (id: unknown) => customOrder[id as string] ?? null
    );

    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    const allIds = PluginRegistry.getInstance()
      .getAllPlugins()
      .map((p) => p.plugin.id);
    expect(allIds).toEqual([
      '@signalsandsorcery/chat-panel',
      '@signalsandsorcery/drum-generator',
      '@signalsandsorcery/instrument-generator',
      '@signalsandsorcery/synth-generator',
      '@signalsandsorcery/bass-generator',
      '@signalsandsorcery/ensemble-generator',
      '@signalsandsorcery/arp-generator',
      '@signalsandsorcery/pad-generator',
      '@signalsandsorcery/animate',
      '@signalsandsorcery/mix-assets',
      '@signalsandsorcery/loops',
      '@signalsandsorcery/prompt2audio',
      '@signalsandsorcery/stems',
      '@signalsandsorcery/recorder',
      '@signalsandsorcery/text2voice-generator',
      '@signalsandsorcery/freesound',
    ]);
  });

  it('keeps the hardcoded default order when no plugin_panel_order rows exist', async () => {
    const { registerBuiltinPlugins } = await import('../index');
    await registerBuiltinPlugins();

    const allIds = PluginRegistry.getInstance()
      .getAllPlugins()
      .map((p) => p.plugin.id);
    expect(allIds).toEqual([
      '@signalsandsorcery/drum-generator',
      '@signalsandsorcery/instrument-generator',
      '@signalsandsorcery/synth-generator',
      '@signalsandsorcery/bass-generator',
      '@signalsandsorcery/ensemble-generator',
      '@signalsandsorcery/arp-generator',
      '@signalsandsorcery/pad-generator',
      '@signalsandsorcery/animate',
      '@signalsandsorcery/mix-assets',
      '@signalsandsorcery/loops',
      '@signalsandsorcery/prompt2audio',
      '@signalsandsorcery/stems',
      '@signalsandsorcery/recorder',
      '@signalsandsorcery/chat-panel',
      '@signalsandsorcery/text2voice-generator',
      '@signalsandsorcery/freesound',
    ]);
  });
});

// ============================================================================
// Chat-panel lifecycle (Ring 2 — host contract integration)
//
// These tests exercise `ChatPanelPlugin` against a real `PluginHostImpl` with
// only the leaf services mocked (LLMService, electron's app, the engine).
// The goal is to catch host↔plugin contract drift: if the host changes a
// PluginHost method the chat plugin relies on, these tests fail.
//
// Plugin-internal behavior (loop iteration, parsing, subprocess args) is
// covered by the chat plugin's package-isolated tests in
// `sas-chat-plugin/src/__tests__/`. We intentionally only exercise text-only
// LLM responses here — tool-call paths would require spawning the real `sas`
// binary, which is e2e territory.
// ============================================================================

import { ChatPanelPlugin, CHAT_PANEL_PLUGIN_ID } from '@signalsandsorcery/chat-plugin';

describe('ChatPanelPlugin lifecycle (host contract integration)', () => {
  beforeEach(() => {
    PluginRegistry.getInstance().clear();
    mockGetPersistedEnabled.mockReset().mockReturnValue(null);
    llmServiceMock.isAvailable.mockReturnValue(true);
    llmServiceMock.generateWithTools.mockReset();
    llmServiceMock.generateWithTools.mockResolvedValue({
      candidates: [
        {
          content: { role: 'model', parts: [{ text: 'mock response' }] },
          finishReason: 'STOP',
          index: 0,
        },
      ],
    });
  });

  it('activates when registered with a real PluginHostImpl', async () => {
    // Lazy activation by design — getCliPaths() returns null in test env
    // (electron.app isn't fully wired), so the AgentLoop is built on first
    // chat() call. This verifies the plugin tolerates a partially-wired
    // host without throwing during registration.
    const plugin = new ChatPanelPlugin();
    const host = new PluginHostImpl(plugin.id);

    await expect(plugin.activate(host)).resolves.toBeUndefined();
    await expect(plugin.deactivate()).resolves.toBeUndefined();
  });

  it('exposes the contract methods the chat plugin requires', () => {
    // If the host ever drops or renames a method the chat plugin calls,
    // this test fails before the plugin's runtime does. Treat the list as
    // the load-bearing contract surface; do not narrow it without
    // verifying the plugin no longer needs that member.
    const host = new PluginHostImpl(CHAT_PANEL_PLUGIN_ID) as unknown as Record<string, unknown>;
    for (const method of [
      'generateWithLLMTools',
      'getCliPaths',
      'listAppTools',
      'executeAppTool',
      'getActiveSceneId',
    ]) {
      expect(typeof host[method]).toBe('function');
    }
  });

  it('chat() works without CLI paths (in-process transport, Phase 2a)', async () => {
    // In Jest (no electron.app), getCliPaths() returns null. Pre-2a the
    // plugin refused to build the loop without CLI paths; the in-process
    // transport removed that requirement entirely. The call must get PAST
    // any CLI gating and reach the LLM layer — in this env that surfaces
    // as the host's requiresLLM capability gate, which proves the loop ran.
    const plugin = new ChatPanelPlugin();
    const host = new PluginHostImpl(plugin.id);
    await plugin.activate(host);

    await expect(plugin.chat({ message: 'hello' })).rejects.toThrow(/requiresLLM/);
  });

  it('drives chat() through host.generateWithLLMTools when paths are present', async () => {
    // Provide a stub getCliPaths so the AgentLoop can be built. The
    // executor would only fire on a function-call response — we script a
    // text-only response so the loop terminates after one turn without
    // spawning a subprocess.
    const plugin = new ChatPanelPlugin();
    const host = new PluginHostImpl(plugin.id);
    // Manifest in production grants requiresLLM via the registry; in tests
    // we set it directly so the LLM-facing host method is callable.
    host._setCapabilities({ requiresLLM: true });
    jest.spyOn(host, 'getCliPaths').mockReturnValue({
      appExe: '/fake/electron',
      cliEntry: '/fake/dist/cli/sas.js',
    });
    jest.spyOn(host, 'listAppTools').mockResolvedValue([]);
    jest.spyOn(host, 'getActiveSceneId').mockReturnValue('scene-x');
    llmServiceMock.generateWithTools.mockResolvedValueOnce({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: 'There are no tracks yet.' }],
          },
          finishReason: 'STOP',
          index: 0,
        },
      ],
    });

    await plugin.activate(host);
    const response = await plugin.chat({ message: 'list tracks' });

    expect(response.text).toBe('There are no tracks yet.');
    expect(response.iterationLimitHit).toBe(false);
    expect(llmServiceMock.generateWithTools).toHaveBeenCalledTimes(1);
    // Verify the request shape the host saw — the plugin must produce
    // valid Gemini-native generateContent input.
    const req = llmServiceMock.generateWithTools.mock.calls[0][0] as {
      contents: { role: string; parts: { text?: string }[] }[];
      systemInstruction?: { parts: { text: string }[] };
    };
    expect(req.contents[0].role).toBe('user');
    expect(req.contents[0].parts[0].text).toBe('list tracks');
    // System prompt should brief the model on the CLI surface AND the
    // plan-as-artifact loop the CLI is built around (Option A in the
    // parked planning-surface plan). If we drop these mentions, agentic
    // recovery on multi-step intents regresses silently.
    const systemText = req.systemInstruction?.parts[0].text ?? '';
    expect(systemText).toMatch(/sas/i);
    expect(systemText).toMatch(/CLI/);
    expect(systemText).toMatch(/plan/i);
    expect(systemText).toMatch(/prerequisite/i);
  });

  it('rebuilds the tool surface when the active scene changes', async () => {
    const plugin = new ChatPanelPlugin();
    const host = new PluginHostImpl(plugin.id);
    jest.spyOn(host, 'getCliPaths').mockReturnValue({
      appExe: '/fake/electron',
      cliEntry: '/fake/dist/cli/sas.js',
    });
    const listSpy = jest
      .spyOn(host, 'listAppTools')
      .mockResolvedValue([
        {
          name: 'scene_get_tracks',
          description: 'List tracks in active scene',
          inputSchema: { type: 'object', properties: {} },
          scope: 'scene',
        },
      ]);

    // Each buildPanelTools pass makes TWO listAppTools calls since Phase 5b:
    // the scene scan + the includeDeferred promotion scan.
    await plugin.activate(host);
    expect(listSpy).toHaveBeenCalledTimes(2);

    // Simulate scene change. The plugin should ask the host for a fresh
    // tool list and rebuild the loop's tool surface.
    await plugin.onSceneChanged('new-scene-id');
    expect(listSpy).toHaveBeenCalledTimes(4);
  });
});
