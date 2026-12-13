/**
 * S-390: the visible command layer's tools carry three- and four-word `cli.command`s (`ui scene select`,
 * `ui track fader set`); the generator nests them under their group, so `sas ui scene select --scene-id S
 * --performance narrated` reaches `/execute` as `ui_scene_select { sceneId, performance }`. Two-word commands are
 * unchanged, and a word a two-word verb already owns is never shadowed.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Command } from 'commander';

jest.mock('os', () => {
  const actual = jest.requireActual('os');
  return { ...actual, homedir: () => process.env.SAS_TEST_HOME || actual.homedir() };
});
const mockSent: Array<{ name: string; params: Record<string, unknown> }> = [];
jest.mock('../client', () => ({
  SASClient: class {
    async execute(name: string, params: Record<string, unknown>): Promise<unknown> {
      mockSent.push({ name, params });
      return { success: true, data: { success: true } };
    }
  },
}));
jest.mock('../output', () => ({ printToolResult: (): void => undefined, exitCodeFromToolResult: (): number => 0 }));

import { inferGrouping, registerGeneratedCommands, saveManifest } from '../generated-commands';

const PERFORMANCE = { type: 'string', enum: ['instant', 'narrated'] };

let tmpHome: string;
let exitSpy: jest.SpyInstance;
beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-nested-'));
  process.env.SAS_TEST_HOME = tmpHome;
  mockSent.length = 0;
  exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code ?? 0}`);
  }) as never);
  saveManifest([
    {
      name: 'ui_scene_select',
      description: 'Select scene',
      inputSchema: { type: 'object', properties: { sceneId: { type: 'string' }, performance: PERFORMANCE }, required: ['sceneId'] },
      cli: { command: 'ui scene select' },
    },
    {
      name: 'ui_track_fader_set',
      description: 'Set fader',
      inputSchema: { type: 'object', properties: { trackId: { type: 'string' }, value: { type: 'number' }, performance: PERFORMANCE }, required: ['trackId', 'value'] },
      cli: { command: 'ui track fader set' },
    },
    {
      name: 'ui_track_mute',
      description: 'Mute',
      inputSchema: { type: 'object', properties: { trackId: { type: 'string' }, muted: { type: 'boolean' } }, required: ['trackId'] },
      cli: { command: 'ui track mute' },
    },
    {
      name: 'ui_view_state',
      description: 'View state',
      inputSchema: { type: 'object', properties: {} },
      cli: { command: 'ui view-state' },
    },
    {
      name: 'ui_find_deep',
      description: 'Would nest under the two-word verb "find"',
      inputSchema: { type: 'object', properties: {} },
      cli: { command: 'ui find deep' },
    },
    {
      name: 'ui_find',
      description: 'Find',
      inputSchema: { type: 'object', properties: { testId: { type: 'string' } } },
      cli: { command: 'ui find' },
    },
  ]);
});
afterEach(() => {
  exitSpy.mockRestore();
  delete process.env.SAS_TEST_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

async function run(argv: string[]): Promise<{ name: string; params: Record<string, unknown> } | undefined> {
  const program = new Command();
  program.name('sas').exitOverride();
  registerGeneratedCommands(program, () => ({}));
  try {
    await program.parseAsync(['node', 'sas', ...argv]);
  } catch (err) {
    if (!(err instanceof Error) || !/^exit 0$/.test(err.message)) throw err;
  }
  return mockSent[0];
}

describe('nested generated commands (S-390)', () => {
  it('inferGrouping splits group / path / verb', () => {
    expect(inferGrouping({ name: 'ui_scene_select', description: '', cli: { command: 'ui scene select' } })).toEqual({ group: 'ui', path: ['scene'], verb: 'select' });
    expect(inferGrouping({ name: 'x', description: '', cli: { command: 'ui track fader set' } })).toEqual({ group: 'ui', path: ['track', 'fader'], verb: 'set' });
    expect(inferGrouping({ name: 'x', description: '', cli: { command: 'scene create' } })).toEqual({ group: 'scene', verb: 'create' });
  });

  it('sas ui scene select --scene-id S --performance narrated → ui_scene_select', async () => {
    expect(await run(['ui', 'scene', 'select', '--scene-id', 'scene-1', '--performance', 'narrated'])).toEqual({
      name: 'ui_scene_select',
      params: { sceneId: 'scene-1', performance: 'narrated' },
    });
  });

  it('four words, and a sibling under the same subgroup', async () => {
    expect(await run(['ui', 'track', 'fader', 'set', '--track-id', 't1', '--value', '0.4'])).toEqual({
      name: 'ui_track_fader_set',
      params: { trackId: 't1', value: 0.4 },
    });
    mockSent.length = 0;
    expect((await run(['ui', 'track', 'mute', '--track-id', 't1']))?.name).toBe('ui_track_mute');
  });

  it('two-word verbs in the same group still work, and are never shadowed by a nested path', async () => {
    expect((await run(['ui', 'view-state']))?.name).toBe('ui_view_state');
    const program = new Command();
    registerGeneratedCommands(program, () => ({}));
    const ui = program.commands.find((c) => c.name() === 'ui')!;
    const find = ui.commands.find((c) => c.name() === 'find')!;
    expect(find.commands).toHaveLength(0); // `ui find deep` did not turn `ui find` into a group
    expect(ui.commands.filter((c) => c.name() === 'find')).toHaveLength(1);
  });
});
