/**
 * S-388: `sas goal …` / `sas memory …` come from the goal ledger tools' `cli.command` in the app's
 * manifest. Real Commander parsing of real argv against a manifest fixture that mirrors the tools'
 * schemas (sas-app/src/main/tools/goal-tools.ts); only the HTTP client and process.exit are faked.
 * Also: `sas goal current --brief` prints the briefing bytes (the tool returns it as the message with
 * no next steps).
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

const GOAL = { type: 'string', description: 'Goal id' };
type Manifest = Parameters<typeof saveManifest>[0];
const MANIFEST: Manifest = [
  {
    name: 'goal_create',
    description: 'goal_create: start a goal',
    deferLoading: true,
    scope: 'project',
    inputSchema: {
      type: 'object',
      properties: {
        brief: { type: 'string' },
        title: { type: 'string' },
        outcome: { type: 'object' },
        scenes: { type: 'array', items: { type: 'string' } },
        claimMode: { type: 'string', enum: ['shared', 'exclusive'] },
        activate: { type: 'boolean' },
      },
      required: ['brief'],
    },
    cli: { command: 'goal create', examples: ['sas goal create --brief "…"'] },
  },
  {
    name: 'goal_update',
    description: 'goal_update: revise a goal',
    deferLoading: true,
    inputSchema: { type: 'object', properties: { goal: GOAL, outcome: { type: 'object' }, blocker: { type: 'string' } }, required: ['goal'] },
    cli: { command: 'goal update', examples: ['sas goal update --goal <id>'] },
  },
  {
    name: 'goal_current',
    description: 'goal_current: the current goal',
    deferLoading: true,
    inputSchema: { type: 'object', properties: { goal: GOAL, brief: { type: 'boolean' } }, required: [] },
    cli: { command: 'goal current', examples: ['sas goal current --brief'] },
  },
  {
    name: 'memory_write',
    description: 'memory_write: remember',
    deferLoading: true,
    inputSchema: {
      type: 'object',
      properties: { statement: { type: 'string' }, kind: { type: 'string' }, source: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' } },
      required: ['statement', 'kind'],
    },
    cli: { command: 'memory write', examples: ['sas memory write --statement "…" --kind preference'] },
  },
];

let tmpHome: string;
let exitSpy: jest.SpyInstance;
let errSpy: jest.SpyInstance;
beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-goal-'));
  process.env.SAS_TEST_HOME = tmpHome;
  mockSent.length = 0;
  exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code ?? 0}`);
  }) as never);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  saveManifest(MANIFEST);
});
afterEach(() => {
  exitSpy.mockRestore();
  errSpy.mockRestore();
  delete process.env.SAS_TEST_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

async function run(...argv: string[]): Promise<{ name: string; params: Record<string, unknown> } | undefined> {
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

describe('sas goal / sas memory (S-388)', () => {
  it('cli.command places the tools under the goal and memory groups', () => {
    expect(inferGrouping(MANIFEST[0])).toEqual({ group: 'goal', verb: 'create' });
    expect(inferGrouping(MANIFEST[3])).toEqual({ group: 'memory', verb: 'write' });
  });

  it('sas goal create --brief "…" sends the words verbatim, scenes as a list, the claim mode', async () => {
    const sent = await run('goal', 'create', '--brief', 'make the chorus hit harder, keep the 4-bar loop', '--scenes', 's1,s2', '--claim-mode', 'exclusive');
    expect(sent).toEqual({
      name: 'goal_create',
      params: { brief: 'make the chorus hit harder, keep the 4-bar loop', scenes: ['s1', 's2'], claimMode: 'exclusive' },
    });
  });

  it('sas goal create without --brief is refused before sending', async () => {
    await expect(run('goal', 'create', '--title', 'x')).rejects.toThrow('exit 2');
    expect(mockSent).toEqual([]);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('missing required option: --brief');
  });

  it('sas goal update --outcome takes the outcome as JSON', async () => {
    const sent = await run('goal', 'update', '--goal', 'g1', '--outcome', '{"version":"outcome-1","clauses":[{"kind":"bars","value":4}]}');
    expect(sent?.params).toEqual({ goal: 'g1', outcome: { version: 'outcome-1', clauses: [{ kind: 'bars', value: 4 }] } });
  });

  it('sas goal current --brief sends brief: true', async () => {
    expect((await run('goal', 'current', '--brief'))?.params).toEqual({ brief: true });
  });

  it('sas memory write sends tags as a list and confidence as a number', async () => {
    const sent = await run('memory', 'write', '--statement', 'no reverb on the kick', '--kind', 'preference', '--source', 'user_said', '--tags', 'kick,fx', '--confidence', '0.9');
    expect(sent).toEqual({
      name: 'memory_write',
      params: { statement: 'no reverb on the kick', kind: 'preference', source: 'user_said', tags: ['kick', 'fx'], confidence: 0.9 },
    });
  });
});

describe('sas goal current --brief prints the briefing bytes', () => {
  it('the message is printed verbatim and nothing follows it when nextSteps is empty', () => {
    const { printToolResult } = jest.requireActual('../output') as typeof import('../output');
    const briefing = '# Goal: make it hit harder\nid g1 · status active\n\n## Brief (the user’s words, verbatim)\nmake it hit harder';
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      printToolResult({ success: true, data: { success: true, action: 'goal_current', message: briefing, nextSteps: [] } });
      expect(logSpy.mock.calls).toEqual([[briefing]]);
    } finally {
      logSpy.mockRestore();
    }
  });
});
