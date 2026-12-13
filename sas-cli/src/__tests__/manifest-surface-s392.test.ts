/**
 * S-392: the one-CLI generator side. The app's manifest (ToolDefinition.cli + the S-387 fields) drives sas-cli:
 *   - the run / skill tools become `sas runs start|end|get|list` and `sas skill search|load` from `cli.command`;
 *   - generated `--help` states read-only / consent class / async job from the manifest;
 *   - SAS_RUN_ID binds every call to a run (`X-SAS-Run-Id`); unset sends nothing new.
 * $HOME is redirected so the developer's ~/.sas cache is never touched.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Command } from 'commander';

jest.mock('os', () => {
  const actual = jest.requireActual('os');
  return { ...actual, homedir: () => process.env.SAS_TEST_HOME || actual.homedir() };
});

import { saveManifest, registerGeneratedCommands, manifestHelpLines } from '../generated-commands';
import { requestHeaders, SASClient } from '../client';

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-s392-'));
  process.env.SAS_TEST_HOME = tmpHome;
});

afterEach(() => {
  delete process.env.SAS_TEST_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const RUN_AND_SKILL_ACTIONS: Parameters<typeof saveManifest>[0] = [
  { name: 'run_start', description: 'Open a RUN', deferLoading: true, cli: { command: 'runs start' }, inputSchema: { type: 'object', properties: { goalId: { type: 'string' } } } },
  { name: 'run_end', description: 'Close a RUN', deferLoading: true, cli: { command: 'runs end' }, inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] } },
  { name: 'run_get', description: 'Read a RUN', deferLoading: true, readOnly: true, cli: { command: 'runs get' }, inputSchema: { type: 'object', properties: { runId: { type: 'string' } } } },
  { name: 'run_list', description: 'List RUNS', deferLoading: true, readOnly: true, cli: { command: 'runs list' } },
  { name: 'skill_search', description: 'Search skills', deferLoading: true, readOnly: true, cli: { command: 'skill search' }, inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'skill_load', description: 'Load a skill', deferLoading: true, readOnly: true, cli: { command: 'skill load' }, inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
  { name: 'shell_exec', description: 'Run a command', consentClass: 'shell', cli: { command: 'shell exec' }, inputSchema: { type: 'object', properties: { command: { type: 'string' } } } },
  { name: 'sas_split_stems', description: 'Split stems', asyncJob: true, cli: { command: 'stems split' } },
];

function helpOf(cmd: Command): string {
  let out = '';
  cmd.configureOutput({ writeOut: (s: string) => { out += s; }, writeErr: (s: string) => { out += s; } });
  cmd.outputHelp();
  return out;
}

describe('the manifest drives the CLI surface (S-392)', () => {
  it('generates `sas runs …` and `sas skill …` from cli.command', () => {
    saveManifest(RUN_AND_SKILL_ACTIONS);
    const program = new Command();
    registerGeneratedCommands(program, () => ({}));
    const runs = program.commands.find((c) => c.name() === 'runs');
    const skill = program.commands.find((c) => c.name() === 'skill');
    expect(runs?.commands.map((c) => c.name()).sort()).toEqual(['end', 'get', 'list', 'start']);
    expect(skill?.commands.map((c) => c.name()).sort()).toEqual(['load', 'search']);
  });

  it('generated help states read-only, the consent class and async jobs', () => {
    saveManifest(RUN_AND_SKILL_ACTIONS);
    const program = new Command();
    registerGeneratedCommands(program, () => ({}));
    const sub = (group: string, verb: string): Command =>
      program.commands.find((c) => c.name() === group)!.commands.find((c) => c.name() === verb)!;
    expect(helpOf(sub('runs', 'get'))).toContain('[read-only');
    expect(helpOf(sub('runs', 'start'))).not.toContain('[read-only');
    expect(helpOf(sub('shell', 'exec'))).toContain('asks for consent (class: shell)');
    expect(helpOf(sub('stems', 'split'))).toContain('sas job wait <jobId>');
  });

  it('manifestHelpLines is empty for an older manifest without the fields', () => {
    expect(manifestHelpLines({})).toEqual([]);
    expect(manifestHelpLines({ readOnly: true, consentClass: 'web', asyncJob: true })).toHaveLength(3);
  });
});

describe('SAS_RUN_ID → X-SAS-Run-Id (S-392)', () => {
  it('adds the run header only when set, alongside the token', () => {
    expect(requestHeaders(undefined, {})).toEqual({});
    expect(requestHeaders('tok', {})).toEqual({ Authorization: 'Bearer tok' });
    expect(requestHeaders('tok', { SAS_RUN_ID: ' run_1 ' })).toEqual({ Authorization: 'Bearer tok', 'X-SAS-Run-Id': 'run_1' });
    expect(requestHeaders(undefined, { SAS_RUN_ID: '   ' })).toEqual({});
  });
});


test('deferred clear-clip discovery preserves help and exact no-argument tool dispatch', async () => {
  saveManifest([{ name: 'recording_clear_input_clip_indicator', deferLoading: true,
    description: 'Acknowledge clearing the input meter clip latch; does not guarantee the live signal stays unclipped.',
    cli: { command: 'input clear-clip', examples: ['sas input clear-clip'] },
    inputSchema: { type: 'object', properties: {}, required: [] },
  }]);
  const program = new Command();
  registerGeneratedCommands(program, () => ({}));
  const command = program.commands.find(c => c.name() === 'input')?.commands.find(c => c.name() === 'clear-clip');
  expect(command).toBeDefined();
  expect(helpOf(command!)).toContain('does not guarantee');
  const execute = jest.spyOn(SASClient.prototype, 'execute').mockResolvedValue({ success: true, data: { success: true, changes: { acknowledged: true } } });
  const exit = jest.spyOn(process, 'exit').mockImplementation((() => { throw new Error('test exit'); }) as never);
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  try {
    await expect(program.parseAsync(['node', 'sas', 'input', 'clear-clip'])).rejects.toThrow('test exit');
    expect(execute).toHaveBeenCalledWith('recording_clear_input_clip_indicator', {});
    expect(exit).toHaveBeenCalledWith(0);
  } finally { execute.mockRestore(); exit.mockRestore(); log.mockRestore(); }
});
