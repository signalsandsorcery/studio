/**
 * Tests for PluginRegistry skill collection (AI Harness foundation)
 *
 * Verifies:
 * - Skills are collected from plugins on activation
 * - Skills are cleared on deactivation
 * - Skills are queryable by plugin ID and globally
 * - Skills convert to ToolDefinition format with namespaced names
 * - Plugins without getSkills() are handled gracefully
 * - getSkills() errors don't block activation
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { PluginRegistry } from '../plugin-registry';
import type {
  GeneratorPlugin,
  PluginManifest,
  PluginHost,
  PluginSkill,
} from '../../../shared/types/plugin-sdk.types';

/** Create a minimal mock plugin */
function makePlugin(
  id: string,
  overrides?: Partial<GeneratorPlugin>
): GeneratorPlugin {
  return {
    id,
    displayName: `Plugin ${id}`,
    version: '1.0.0',
    description: `Test plugin ${id}`,
    generatorType: 'midi',
    activate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deactivate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    getUIComponent: jest.fn().mockReturnValue(() => null) as GeneratorPlugin['getUIComponent'],
    getSettingsSchema: jest.fn().mockReturnValue(null) as GeneratorPlugin['getSettingsSchema'],
    ...overrides,
  };
}

/** Create a minimal manifest */
function makeManifest(id: string): PluginManifest {
  return {
    id,
    displayName: `Plugin ${id}`,
    version: '1.0.0',
    description: `Test manifest ${id}`,
    generatorType: 'midi',
    main: 'index.js',
  };
}

/** Create a minimal mock host */
function makeHost(): PluginHost {
  return {} as PluginHost;
}

/** Create sample skills */
function makeSampleSkills(): PluginSkill[] {
  return [
    {
      id: 'generate_bassline',
      description: 'Generate a MIDI bassline for the active scene',
      inputSchema: {
        type: 'object',
        properties: {
          style: { type: 'string', description: 'Bass style (e.g., walking, root-note)' },
        },
        required: ['style'],
      },
    },
    {
      id: 'shuffle_presets',
      description: 'Randomize synth presets on all owned tracks',
      inputSchema: { type: 'object' },
      isReadOnly: false,
    },
  ];
}

describe('PluginRegistry Skills', () => {
  let registry: PluginRegistry;

  beforeEach(() => {
    registry = PluginRegistry.getInstance();
    registry.clear();
  });

  it('collects skills from a plugin with getSkills()', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const skills = makeSampleSkills();
    const plugin = makePlugin('skill-plugin', {
      getSkills: jest.fn<() => PluginSkill[]>().mockReturnValue(skills),
    });

    registry.register(plugin, makeManifest('skill-plugin'));
    await registry.activate('skill-plugin', makeHost());

    const collected = registry.getPluginSkills('skill-plugin');
    expect(collected).toHaveLength(2);
    expect(collected[0].id).toBe('generate_bassline');
    expect(collected[1].id).toBe('shuffle_presets');

    logSpy.mockRestore();
  });

  it('returns empty array for plugin without getSkills()', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('no-skills');
    registry.register(plugin, makeManifest('no-skills'));
    await registry.activate('no-skills', makeHost());

    expect(registry.getPluginSkills('no-skills')).toEqual([]);

    logSpy.mockRestore();
  });

  it('returns empty array for unregistered plugin', () => {
    expect(registry.getPluginSkills('nonexistent')).toEqual([]);
  });

  it('clears skills on deactivation', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('deact-skills', {
      getSkills: jest.fn<() => PluginSkill[]>().mockReturnValue(makeSampleSkills()),
    });
    registry.register(plugin, makeManifest('deact-skills'));
    await registry.activate('deact-skills', makeHost());

    expect(registry.getPluginSkills('deact-skills')).toHaveLength(2);

    await registry.deactivate('deact-skills');

    expect(registry.getPluginSkills('deact-skills')).toEqual([]);

    logSpy.mockRestore();
  });

  it('clears skills on clear()', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('clear-skills', {
      getSkills: jest.fn<() => PluginSkill[]>().mockReturnValue(makeSampleSkills()),
    });
    registry.register(plugin, makeManifest('clear-skills'));
    await registry.activate('clear-skills', makeHost());

    registry.clear();

    expect(registry.getPluginSkills('clear-skills')).toEqual([]);

    logSpy.mockRestore();
  });

  it('getSkills() error does not block activation', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const plugin = makePlugin('bad-skills', {
      getSkills: jest.fn<() => PluginSkill[]>().mockImplementation(() => {
        throw new Error('skill init failed');
      }),
    });
    registry.register(plugin, makeManifest('bad-skills'));
    await registry.activate('bad-skills', makeHost());

    // Plugin should still be active even though getSkills() failed
    expect(registry.getStatus('bad-skills')).toBe('active');
    expect(registry.getPluginSkills('bad-skills')).toEqual([]);

    logSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('getAllSkills() aggregates skills from multiple active plugins', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin1 = makePlugin('synth-gen', {
      getSkills: jest.fn<() => PluginSkill[]>().mockReturnValue([
        { id: 'gen_bass', description: 'Generate bass', inputSchema: { type: 'object' as const } },
      ]),
    });
    const plugin2 = makePlugin('drum-machine', {
      getSkills: jest.fn<() => PluginSkill[]>().mockReturnValue([
        { id: 'gen_pattern', description: 'Generate drum pattern', inputSchema: { type: 'object' as const } },
        { id: 'apply_swing', description: 'Apply swing', inputSchema: { type: 'object' as const } },
      ]),
    });
    const plugin3 = makePlugin('no-skills-plugin');

    registry.register(plugin1, makeManifest('synth-gen'), { sortOrder: 0 });
    registry.register(plugin2, makeManifest('drum-machine'), { sortOrder: 1 });
    registry.register(plugin3, makeManifest('no-skills-plugin'), { sortOrder: 2 });

    await registry.activate('synth-gen', makeHost());
    await registry.activate('drum-machine', makeHost());
    await registry.activate('no-skills-plugin', makeHost());

    const allSkills = registry.getAllSkills();
    expect(allSkills).toHaveLength(3);
    expect(allSkills.map((s) => `${s.pluginId}:${s.skill.id}`)).toEqual([
      'synth-gen:gen_bass',
      'drum-machine:gen_pattern',
      'drum-machine:apply_swing',
    ]);

    logSpy.mockRestore();
  });

  it('getAllSkills() excludes skills from inactive plugins', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('inactive-skills', {
      getSkills: jest.fn<() => PluginSkill[]>().mockReturnValue(makeSampleSkills()),
    });
    registry.register(plugin, makeManifest('inactive-skills'));
    await registry.activate('inactive-skills', makeHost());

    expect(registry.getAllSkills()).toHaveLength(2);

    await registry.deactivate('inactive-skills');

    expect(registry.getAllSkills()).toHaveLength(0);

    logSpy.mockRestore();
  });

  it('getSkillsAsToolDefinitions() produces namespaced ToolDefinitions', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('tool-bridge', {
      getSkills: jest.fn<() => PluginSkill[]>().mockReturnValue(makeSampleSkills()),
    });
    registry.register(plugin, makeManifest('tool-bridge'));
    await registry.activate('tool-bridge', makeHost());

    const mockHandler = jest.fn<(pluginId: string, skillId: string, params: Record<string, unknown>) => Promise<import('../../../shared/types/tool-registry.types').OperationResult>>()
      .mockResolvedValue({ success: true, action: 'test', message: 'ok' });

    const tools = registry.getSkillsAsToolDefinitions(mockHandler);

    expect(tools).toHaveLength(2);
    expect(tools[0].name).toBe('plugin:tool-bridge:generate_bassline');
    expect(tools[0].description).toBe('[tool-bridge] Generate a MIDI bassline for the active scene');
    expect(tools[0].inputSchema.required).toEqual(['style']);
    expect(tools[1].name).toBe('plugin:tool-bridge:shuffle_presets');

    logSpy.mockRestore();
  });

  it('getSkillsAsToolDefinitions() handler delegates correctly', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('handler-test', {
      getSkills: jest.fn<() => PluginSkill[]>().mockReturnValue([
        { id: 'my_skill', description: 'Test skill', inputSchema: { type: 'object' as const } },
      ]),
    });
    registry.register(plugin, makeManifest('handler-test'));
    await registry.activate('handler-test', makeHost());

    const mockHandler = jest.fn<(pluginId: string, skillId: string, params: Record<string, unknown>) => Promise<import('../../../shared/types/tool-registry.types').OperationResult>>()
      .mockResolvedValue({ success: true, action: 'skill_exec', message: 'done' });

    const tools = registry.getSkillsAsToolDefinitions(mockHandler);
    const result = await tools[0].handler({ style: 'walking' });

    expect(mockHandler).toHaveBeenCalledWith('handler-test', 'my_skill', { style: 'walking' });
    expect(result.success).toBe(true);

    logSpy.mockRestore();
  });

  it('plugins with empty skills array are not stored', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});

    const plugin = makePlugin('empty-skills', {
      getSkills: jest.fn<() => PluginSkill[]>().mockReturnValue([]),
    });
    registry.register(plugin, makeManifest('empty-skills'));
    await registry.activate('empty-skills', makeHost());

    expect(registry.getPluginSkills('empty-skills')).toEqual([]);
    expect(registry.getAllSkills()).toHaveLength(0);

    logSpy.mockRestore();
  });
});
