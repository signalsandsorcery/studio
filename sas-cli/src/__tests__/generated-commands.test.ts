/**
 * Tier 2: generated-commands unit tests.
 *
 * Pure-function coverage of:
 *   - inferGrouping per known prefix family
 *   - manifest persistence (load/save round-trip)
 *   - explicit cli.command override behavior
 *   - registerGeneratedCommands integration with a Commander program
 *
 * Manifest file location is the user's `~/.sas/actions-manifest.json`. To
 * keep these tests hermetic we redirect $HOME to a per-test temp dir.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Command } from 'commander';

// Mock os.homedir() to point at a per-test temp directory. Without this,
// jest workers don't observe `process.env.HOME` mutations consistently and
// the tests would clobber the developer's real ~/.sas/actions-manifest.json.
jest.mock('os', () => {
  const actual = jest.requireActual('os');
  return { ...actual, homedir: () => process.env.SAS_TEST_HOME || actual.homedir() };
});

import {
  inferGrouping,
  loadCachedManifest,
  saveManifest,
  registerGeneratedCommands,
} from '../generated-commands';

interface ActionInfo {
  name: string;
  description: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, { type?: string; description?: string; enum?: unknown[] }>;
    required?: string[];
  };
  cli?: { command?: string; examples?: string[]; flagAliases?: Record<string, string> };
}

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-test-'));
  process.env.SAS_TEST_HOME = tmpHome;
});

afterEach(() => {
  delete process.env.SAS_TEST_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('inferGrouping', () => {
  it('respects an explicit cli.command override', () => {
    const a: ActionInfo = {
      name: 'whatever_unrelated',
      description: '',
      cli: { command: 'foo bar' },
    };
    expect(inferGrouping(a)).toEqual({ group: 'foo', verb: 'bar' });
  });

  it('groups scene_*', () => {
    expect(inferGrouping({ name: 'scene_create', description: '' })).toEqual({
      group: 'scene',
      verb: 'create',
    });
    expect(inferGrouping({ name: 'scene_get_all', description: '' })).toEqual({
      group: 'scene',
      verb: 'get_all',
    });
  });

  it('groups dsl_track_* under track', () => {
    expect(inferGrouping({ name: 'dsl_track_create', description: '' })).toEqual({
      group: 'track',
      verb: 'create',
    });
    expect(inferGrouping({ name: 'dsl_list_tracks', description: '' })).toEqual({
      group: 'track',
      verb: 'list',
    });
  });

  it('groups transport tools', () => {
    expect(inferGrouping({ name: 'dsl_play', description: '' })).toEqual({
      group: 'transport',
      verb: 'play',
    });
    expect(inferGrouping({ name: 'dsl_stop', description: '' })).toEqual({
      group: 'transport',
      verb: 'stop',
    });
    expect(inferGrouping({ name: 'dsl_set_tempo', description: '' })).toEqual({
      group: 'transport',
      verb: 'set-tempo',
    });
    expect(inferGrouping({ name: 'dsl_get_tempo_info', description: '' })).toEqual({
      group: 'transport',
      verb: 'tempo',
    });
  });

  it('groups rack_*', () => {
    expect(inferGrouping({ name: 'rack_set_instrument', description: '' })).toEqual({
      group: 'rack',
      verb: 'set_instrument',
    });
  });

  it('groups project_* and list_projects', () => {
    expect(inferGrouping({ name: 'project_get_status', description: '' })).toEqual({
      group: 'project',
      verb: 'get_status',
    });
    expect(inferGrouping({ name: 'list_projects', description: '' })).toEqual({
      group: 'project',
      verb: 'list',
    });
  });

  it('groups workflow tools by hand-coded mapping', () => {
    expect(inferGrouping({ name: 'compose_scene', description: '' })).toEqual({
      group: 'scene',
      verb: 'compose',
    });
    expect(inferGrouping({ name: 'play_scene', description: '' })).toEqual({
      group: 'scene',
      verb: 'play',
    });
    // D-674: render_to_performance was retired with Deck B; no hand-coded mapping remains.
    expect(inferGrouping({ name: 'render_to_performance', description: '' })).toBeNull();
    expect(inferGrouping({ name: 'export_audio', description: '' })).toEqual({
      group: 'render',
      verb: 'export',
    });
    expect(inferGrouping({ name: 'tool_search', description: '' })).toEqual({
      group: 'tools',
      verb: 'search',
    });
    expect(inferGrouping({ name: 'process_audio', description: '' })).toEqual({
      group: 'audio',
      verb: 'process',
    });
    expect(inferGrouping({ name: 'add_instrument', description: '' })).toEqual({
      group: 'instrument',
      verb: 'add',
    });
  });

  it('groups *transition* tools', () => {
    const r = inferGrouping({ name: 'delete_transition', description: '' });
    expect(r?.group).toBe('transition');
    expect(typeof r?.verb).toBe('string');
  });

  it('groups *fx* tools', () => {
    const r = inferGrouping({ name: 'set_scene_fx', description: '' });
    expect(r?.group).toBe('fx');
  });

  it('groups *sample* tools', () => {
    const r = inferGrouping({ name: 'search_samples', description: '' });
    expect(r?.group).toBe('sample');
  });
});

describe('manifest persistence', () => {
  it('returns null when the manifest file does not exist', () => {
    expect(loadCachedManifest()).toBeNull();
  });

  it('round-trips actions through saveManifest + loadCachedManifest', () => {
    const actions: ActionInfo[] = [
      { name: 'scene_create', description: 'Create a scene' },
      { name: 'dsl_play', description: 'Play' },
    ];
    saveManifest(actions);
    const loaded = loadCachedManifest();
    expect(loaded).not.toBeNull();
    expect(loaded!.length).toBe(2);
    expect(loaded![0].name).toBe('scene_create');
  });

  it('returns null on corrupt manifest JSON', () => {
    const dir = path.join(tmpHome, '.sas');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'actions-manifest.json'), '{not valid json');
    expect(loadCachedManifest()).toBeNull();
  });
});

describe('registerGeneratedCommands', () => {
  function makeProgram(): Command {
    const p = new Command();
    p.name('sas');
    return p;
  }

  it('does nothing when manifest is missing', () => {
    const p = makeProgram();
    registerGeneratedCommands(p, () => ({}));
    expect(p.commands).toHaveLength(0);
  });

  it('creates a group and a verb subcommand for a known prefix', () => {
    saveManifest([
      {
        name: 'scene_create',
        description: 'Create a scene',
        inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      },
    ]);
    const p = makeProgram();
    registerGeneratedCommands(p, () => ({}));
    const scene = p.commands.find((c) => c.name() === 'scene');
    expect(scene).toBeDefined();
    expect(scene!.commands.find((c) => c.name() === 'create')).toBeDefined();
  });

  it('skips a (group, verb) already claimed by a hand-written command', () => {
    saveManifest([
      {
        name: 'scene_create',
        description: 'Generated should not register',
        inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
      },
    ]);
    const p = makeProgram();
    // Pre-register a hand-written `scene create` so the generator must skip.
    const sceneCmd = p.command('scene').description('hand-written');
    let called = false;
    sceneCmd.command('create').description('hand-written create').action(() => {
      called = true;
    });
    registerGeneratedCommands(p, () => ({}));
    const sub = sceneCmd.commands.find((c) => c.name() === 'create');
    expect(sub).toBeDefined();
    // The hand-written description must still be there — generator can't have
    // overwritten it.
    expect(sub!.description()).toBe('hand-written create');
    expect(called).toBe(false); // we never invoked it; just ensuring it stayed
  });

  it('reuses an existing group command instead of creating a duplicate', () => {
    saveManifest([
      {
        name: 'scene_activate',
        description: 'Activate a scene',
        inputSchema: { type: 'object', properties: { sceneId: { type: 'string' } } },
      },
    ]);
    const p = makeProgram();
    p.command('scene').description('existing group');
    registerGeneratedCommands(p, () => ({}));
    const sceneGroups = p.commands.filter((c) => c.name() === 'scene');
    expect(sceneGroups).toHaveLength(1);
    expect(sceneGroups[0].commands.find((c) => c.name() === 'activate')).toBeDefined();
  });

  it('honours an explicit cli.command override', () => {
    saveManifest([
      {
        name: 'totally_unrelated_name',
        description: 'Has explicit cli.command',
        cli: { command: 'foo bar' },
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
    const p = makeProgram();
    registerGeneratedCommands(p, () => ({}));
    const foo = p.commands.find((c) => c.name() === 'foo');
    expect(foo).toBeDefined();
    expect(foo!.commands.find((c) => c.name() === 'bar')).toBeDefined();
  });

  it('skips tools that don\'t match any grouping rule', () => {
    saveManifest([
      { name: 'no_grouping_fits_this', description: '' },
    ]);
    const p = makeProgram();
    registerGeneratedCommands(p, () => ({}));
    expect(p.commands).toHaveLength(0);
  });
});
