/**
 * S-135: what a generated `sas <group> <verb>` actually SENDS. The generated
 * commands could not pass objects / arrays (`sas arrangement copy --region …`,
 * `layer --gain-envelope …`) or boolean false, and ignored --idempotency-key.
 * Real Commander parsing of real argv; only the HTTP client, the printer and
 * process.exit are faked.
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

import { parseStructuredFlag, registerGeneratedCommands, saveManifest } from '../generated-commands';

let tmpHome: string;
let exitSpy: jest.SpyInstance;
let errSpy: jest.SpyInstance;
beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-params-'));
  process.env.SAS_TEST_HOME = tmpHome;
  mockSent.length = 0;
  exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code ?? 0}`);
  }) as never);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  saveManifest([
    {
      name: 'arrangement_set_layer',
      description: 'Change one layer',
      inputSchema: {
        type: 'object',
        properties: {
          index: { type: 'number' },
          gainEnvelope: { type: 'array', items: { type: 'object' } },
          tracks: { type: 'array', items: { type: 'string' } },
          region: { type: 'object' },
          linked: { type: 'boolean' },
        },
        required: [],
      },
      cli: { command: 'arrangement layer' },
    },
  ]);
});
afterEach(() => {
  exitSpy.mockRestore();
  errSpy.mockRestore();
  delete process.env.SAS_TEST_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<Record<string, unknown>> {
  const program = new Command();
  program.name('sas').exitOverride();
  registerGeneratedCommands(program, () => ({}));
  try {
    await program.parseAsync(['node', 'sas', 'arrangement', 'layer', ...args]);
  } catch (err) {
    if (!(err instanceof Error) || !/^exit 0$/.test(err.message)) throw err;
  }
  return mockSent[0]?.params ?? {};
}

describe('generated commands send objects, arrays and false (S-135)', () => {
  it('an array of objects as JSON; an object as JSON', async () => {
    const params = await run('--gain-envelope', '[{"beat":0,"db":0},{"beat":16,"db":-12}]', '--region', '{"instance":"Verse (1)","fromBar":1}');
    expect(params.gainEnvelope).toEqual([{ beat: 0, db: 0 }, { beat: 16, db: -12 }]);
    expect(params.region).toEqual({ instance: 'Verse (1)', fromBar: 1 });
  });

  it('an array of strings as a comma list too', async () => {
    expect((await run('--tracks', 'kick,bass')).tracks).toEqual(['kick', 'bass']);
  });

  it('booleans: --flag → true, --flag false → false, --no-flag → false, absent → not sent', async () => {
    expect((await run('--linked')).linked).toBe(true);
    mockSent.length = 0;
    expect((await run('--linked', 'false')).linked).toBe(false);
    mockSent.length = 0;
    expect((await run('--no-linked')).linked).toBe(false);
    mockSent.length = 0;
    expect('linked' in (await run('--index', '1'))).toBe(false);
  });

  it('--idempotency-key is sent as idempotencyKey', async () => {
    expect((await run('--index', '1', '--idempotency-key', 'retry-1')).idempotencyKey).toBe('retry-1');
  });

  it('bad JSON is refused (exit 2, a message), never sent as a string', async () => {
    await expect(run('--region', '{"instance":')).rejects.toThrow('exit 2');
    expect(mockSent).toEqual([]);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('--region is not valid JSON');
  });
});

describe('parseStructuredFlag', () => {
  it('an object flag given a list (or the reverse) is refused with the shape to use', () => {
    expect(parseStructuredFlag('[1]', { type: 'object' }, 'region')).toEqual({ ok: false, message: '--region takes a JSON object ({…})' });
    expect(parseStructuredFlag('{"a":1}', { type: 'array' }, 'tracks')).toEqual({ ok: false, message: '--tracks takes a JSON list ([…])' });
  });
});

describe('renamed commands keep their old verb as a hidden alias (S-135)', () => {
  beforeEach(() => {
    saveManifest([
      {
        name: 'arrangement_duplicate_instance',
        description: 'Copy an instance',
        inputSchema: { type: 'object', properties: { index: { type: 'number' } }, required: [] },
        cli: { command: 'arrangement duplicate-section', deprecatedCommands: ['arrangement duplicate'] },
      },
      {
        name: 'arrangement_delete_region',
        description: 'Silence bars',
        inputSchema: { type: 'object', properties: { track: { type: 'string' } }, required: [] },
        // An old name that a LIVE command now owns stays the live command.
        cli: { command: 'arrangement silence', deprecatedCommands: ['arrangement duplicate-section'] },
      },
    ]);
  });

  async function runVerb(...args: string[]): Promise<void> {
    const program = new Command();
    program.name('sas').exitOverride();
    registerGeneratedCommands(program, () => ({}));
    try {
      await program.parseAsync(['node', 'sas', 'arrangement', ...args]);
    } catch (err) {
      if (!(err instanceof Error) || !/^exit 0$/.test(err.message)) throw err;
    }
  }

  it('the old verb still runs the same tool, after a one-line "now …" note', async () => {
    await runVerb('duplicate', '--index', '1');
    expect(mockSent).toEqual([{ name: 'arrangement_duplicate_instance', params: { index: 1 } }]);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('is now `sas arrangement duplicate-section`');
  });

  it('the new verb runs it with no note', async () => {
    await runVerb('duplicate-section', '--index', '2');
    expect(mockSent).toEqual([{ name: 'arrangement_duplicate_instance', params: { index: 2 } }]);
    expect(errSpy).not.toHaveBeenCalled();
  });

  it('the old verb is hidden from help; a live verb is never shadowed by someone\'s old name', () => {
    const program = new Command();
    program.name('sas');
    registerGeneratedCommands(program, () => ({}));
    const group = program.commands.find((c) => c.name() === 'arrangement');
    const help = group?.helpInformation() ?? '';
    expect(help).toContain('duplicate-section');
    expect(help).not.toMatch(/\bduplicate\b(?!-)/);
    const owners = group?.commands.filter((c) => c.name() === 'duplicate-section') ?? [];
    expect(owners).toHaveLength(1);
  });
});

