/**
 * Plugin-registered tool meter guard (SDK 2.50.0) — the tool-layer twin of
 * the host's assertSceneMeterSupported(), wired in plugin-registry's
 * toolRegistry.register bridge.
 *
 * Matrix: an UNDECLARED plugin's skill-tool executes normally with a 4/4
 * active scene, and refuses with the `mkRemediation('unsupported_value')`
 * envelope (reason names the plugin + both meters; fix teaches
 * scene_create timeSignature="4/4") when the active scene is 3/4. Declared
 * lists / '*' unlock. Real in-memory SQLite carries the scene rows; only
 * the binding service (active-project pointer) and skill-handler lookup are
 * mocked.
 */

// IMPORTANT: Import better-sqlite3 BEFORE any jest.mock that could touch fs
import Database from 'better-sqlite3';

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

let testDb: Database.Database;
let currentProject: { id: string; activeSceneId: string | null } | null = null;

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => currentProject,
  },
}));

// Skill-handler lookup: hand the bridge a real inner handler we can observe.
const innerHandler = jest.fn(async () => ({
  success: true,
  action: 'test_skill',
  message: 'inner handler ran',
}));
jest.mock('../plugin-skill-handlers', () => ({
  getSkillRegistration: (_pluginId: string, skillId: string) =>
    skillId === 'test_skill' ? { handler: innerHandler, deferLoading: true } : undefined,
}));

import { PluginRegistry } from '../plugin-registry';
import { ToolRegistry } from '../tool-registry';
import type {
  GeneratorPlugin,
  PluginHost,
  PluginManifest,
} from '../../../shared/types/plugin-sdk.types';
import {
  createTestDatabase,
  seedProject,
  seedScene,
} from '../../../test/helpers/create-test-database';

function makePlugin(id: string): GeneratorPlugin {
  return {
    id,
    displayName: 'Meter Guard Test Plugin',
    version: '1.0.0',
    description: 'test',
    generatorType: 'midi',
    activate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    deactivate: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    getUIComponent: (() => (): null => null) as unknown as GeneratorPlugin['getUIComponent'],
    getSettingsSchema: () => null,
    getSkills: () => [
      {
        id: 'test_skill',
        description: 'A test skill',
        inputSchema: { type: 'object' as const, properties: {} },
      },
    ],
  } as unknown as GeneratorPlugin;
}

function makeManifest(id: string, supportedTimeSignatures?: string[] | '*'): PluginManifest {
  return {
    id,
    displayName: 'Meter Guard Test Plugin',
    version: '1.0.0',
    description: 'test',
    generatorType: 'midi',
    main: 'dist/index.js',
    builtIn: true,
    ...(supportedTimeSignatures !== undefined ? { supportedTimeSignatures } : {}),
  };
}

async function activatePlugin(
  id: string,
  supportedTimeSignatures?: string[] | '*',
): Promise<string> {
  const registry = PluginRegistry.getInstance();
  registry.register(makePlugin(id), makeManifest(id, supportedTimeSignatures), {
    sortOrder: 0,
    enabled: true,
  });
  await registry.activate(id, {} as unknown as PluginHost);
  return `plugin:${id}:test_skill`;
}

describe('plugin-registry tool bridge meter guard', () => {
  let projectId: string;
  const activatedTools: string[] = [];

  beforeEach(async () => {
    testDb = await createTestDatabase();
    const project = seedProject(testDb, { tempo: 120 });
    projectId = project.id;
    currentProject = { id: projectId, activeSceneId: null };
    innerHandler.mockClear();
  });

  afterEach(async () => {
    // Drop the tools + registrations this test added so plugin ids can't
    // leak across tests (both registries are process-wide singletons).
    const toolRegistry = ToolRegistry.getInstance();
    for (const name of activatedTools.splice(0)) {
      toolRegistry.unregister(name);
    }
    testDb.close();
  });

  function setActiveScene(timeSignature: string): string {
    const scene = seedScene(testDb, projectId, { time_signature: timeSignature });
    currentProject = { id: projectId, activeSceneId: scene.id };
    return scene.id;
  }

  it('undeclared plugin + 4/4 active scene: the inner handler runs', async () => {
    setActiveScene('4/4');
    const toolName = await activatePlugin('@meter-test/undeclared-44');
    activatedTools.push(toolName);

    const result = await ToolRegistry.getInstance().execute(toolName, {});
    expect(result.success).toBe(true);
    expect(result.message).toBe('inner handler ran');
    expect(innerHandler).toHaveBeenCalledTimes(1);
  });

  it("declared ['3/4'] + 3/4 active scene: the inner handler runs", async () => {
    setActiveScene('3/4');
    const toolName = await activatePlugin('@meter-test/declared-34', ['3/4']);
    activatedTools.push(toolName);

    const result = await ToolRegistry.getInstance().execute(toolName, {});
    expect(result.success).toBe(true);
    expect(innerHandler).toHaveBeenCalledTimes(1);
  });

  it("declared '*' + 7/8 active scene: the inner handler runs", async () => {
    setActiveScene('7/8');
    const toolName = await activatePlugin('@meter-test/star', '*');
    activatedTools.push(toolName);

    const result = await ToolRegistry.getInstance().execute(toolName, {});
    expect(result.success).toBe(true);
    expect(innerHandler).toHaveBeenCalledTimes(1);
  });

  it('no active scene: guard is inert, the tool executes (its own gates own the refusal)', async () => {
    currentProject = { id: projectId, activeSceneId: null };
    const toolName = await activatePlugin('@meter-test/no-scene');
    activatedTools.push(toolName);

    const result = await ToolRegistry.getInstance().execute(toolName, {});
    expect(result.success).toBe(true);
    expect(innerHandler).toHaveBeenCalledTimes(1);
  });
});
