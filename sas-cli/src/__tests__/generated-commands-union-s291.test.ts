/**
 * S-291 — a union-typed parameter (`type: ['number', 'null']` …) from the generated commands. It used to
 * fall through `coerceValue` as a string, so `sas arrangement scene-gain --gain-db -2` sent "-2" and the
 * tool refused it. Each member is now tried in its declared order: "null" → null, a numeric string →
 * number, digits → integer, true/false/1/0 → boolean, anything → string; no match → the raw string.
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

import { coerceValue, registerGeneratedCommands, saveManifest } from '../generated-commands';

let tmpHome: string;
let exitSpy: jest.SpyInstance;
beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-union-'));
  process.env.SAS_TEST_HOME = tmpHome;
  mockSent.length = 0;
  exitSpy = jest.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`exit ${code ?? 0}`);
  }) as never);
  saveManifest([
    {
      // The real tool's schema (sas-app arrangement-kick-tools.ts).
      name: 'arrangement_set_scene_gain',
      description: "Set one scene's level offset",
      inputSchema: {
        type: 'object',
        properties: {
          scene: { type: 'string', description: 'Scene name or id' },
          gainDb: { type: ['number', 'null'], description: 'Level offset in dB (−24 … +24); null clears it' },
        },
        required: ['scene', 'gainDb'],
      },
      cli: { command: 'arrangement scene-gain' },
    },
  ] as never);
});
afterEach(() => {
  exitSpy.mockRestore();
  delete process.env.SAS_TEST_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

async function sceneGain(...args: string[]): Promise<Record<string, unknown>> {
  const program = new Command();
  program.name('sas').exitOverride();
  registerGeneratedCommands(program, () => ({}));
  try {
    await program.parseAsync(['node', 'sas', 'arrangement', 'scene-gain', ...args]);
  } catch (err) {
    if (!(err instanceof Error) || !/^exit 0$/.test(err.message)) throw err;
  }
  return mockSent[0]?.params ?? {};
}

describe('sas arrangement scene-gain (gainDb: number | null)', () => {
  it('--gain-db -2 sends the number -2', async () => {
    expect(await sceneGain('--scene', 'Chorus', '--gain-db', '-2')).toEqual({ scene: 'Chorus', gainDb: -2 });
  });

  it('--gain-db -1.5 sends -1.5; --gain-db null sends null (clears it)', async () => {
    expect((await sceneGain('--scene', 'Chorus', '--gain-db', '-1.5')).gainDb).toBe(-1.5);
    mockSent.length = 0;
    expect((await sceneGain('--scene', 'Chorus', '--gain-db', 'null')).gainDb).toBeNull();
  });
});

describe('coerceValue: unions in their declared order', () => {
  it('number | null', () => {
    const s = { type: ['number', 'null'] };
    expect(coerceValue('-2', s)).toBe(-2);
    expect(coerceValue('0.1', s)).toBe(0.1);
    expect(coerceValue('null', s)).toBeNull();
    expect(coerceValue('loud', s)).toBe('loud'); // no member matches: left for the tool to refuse
    expect(coerceValue('', s)).toBe('');
  });

  it('boolean | null and integer | null', () => {
    expect(coerceValue('true', { type: ['boolean', 'null'] })).toBe(true);
    expect(coerceValue('0', { type: ['boolean', 'null'] })).toBe(false);
    expect(coerceValue('null', { type: ['boolean', 'null'] })).toBeNull();
    expect(coerceValue('maybe', { type: ['boolean', 'null'] })).toBe('maybe');
    expect(coerceValue('3', { type: ['integer', 'null'] })).toBe(3);
    expect(coerceValue('3.5', { type: ['integer', 'null'] })).toBe('3.5'); // not an integer, not null
  });

  it('the declared order decides: string first keeps "null" a string; null first makes it null', () => {
    expect(coerceValue('null', { type: ['string', 'null'] })).toBe('null');
    expect(coerceValue('null', { type: ['null', 'string'] })).toBeNull();
  });

  it('single types are unchanged', () => {
    expect(coerceValue('-2', { type: 'number' })).toBe(-2);
    expect(coerceValue('yes', { type: 'boolean' })).toBe(false);
    expect(coerceValue('7', { type: 'string' })).toBe('7');
  });
});
