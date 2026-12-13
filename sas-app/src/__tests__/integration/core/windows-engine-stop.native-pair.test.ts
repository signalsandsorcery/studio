// eslint-disable-next-line @typescript-eslint/no-var-requires -- jest.spyOn needs the real child_process module object, not an __importStar copy
const childProcess: typeof import('node:child_process') = require('node:child_process');
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EngineTestClient } from './engine-test-client';

type FixtureReadiness = {
  process: ChildProcessWithoutNullStreams;
  waitForReady(): Promise<void>;
  connect(): Promise<void>;
};

const nativeFixture = process.platform === 'win32' && process.env.SAS_CORE_TEST_NATIVE_STOP_FIXTURE === '1';
const nativeTest = nativeFixture ? test : test.skip;
const nativeFixtureSha256 = '7e5cb37852b7bcd1565472bc6b5499991366fe21bc39a75f4291804ff73d9bf6';
const flagName = 'SAS_CORE_WINDOWS_STOP_PIPE';
const flagEntries = (env: NodeJS.ProcessEnv = {}) => Object.entries(env).filter(([key]) => key.toUpperCase() === flagName);
let previous: ReturnType<typeof flagEntries> = [];

beforeEach(() => {
  if (!nativeFixture) return;
  previous = flagEntries(process.env);
  for (const [key] of previous) delete process.env[key];
  process.env.Sas_Core_Windows_Stop_Pipe = 'invalid-inherited-registration';
});

afterEach(() => {
  if (!nativeFixture) return;
  for (const [key] of flagEntries(process.env)) delete process.env[key];
  for (const [key, value] of previous) {
    if (value !== undefined) process.env[key] = value;
  }
});

nativeTest('Studio sends S on descriptor 3 to the reviewed native Rust stop adapter', async () => {
  const port = Number(process.env.SAS_CORE_TEST_PORT);
  const binary = process.env.SAS_CORE_BIN;
  if (process.platform !== 'win32' || !binary || !Number.isInteger(port) || port < 12000 || port > 12999) {
    throw new Error('Run through the Windows core tier with the pinned native stop fixture');
  }
  const digest = createHash('sha256').update(readFileSync(binary)).digest('hex');
  expect(digest).toBe(nativeFixtureSha256);
  const owner = new EngineTestClient(port, true, binary, [], { windowsStopPipe: true });
  const fixture = owner as unknown as FixtureReadiness;
  let stdout = '';
  let stderr = '';
  let closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
  const exits: Array<[number | null, NodeJS.Signals | null]> = [];
  jest.spyOn(fixture, 'connect').mockResolvedValue(undefined);
  jest.spyOn(fixture, 'waitForReady').mockImplementation(async () => {
    const child = fixture.process;
    closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    child.once('exit', (code, signal) => exits.push([code, signal]));
    child.stderr.on('data', bytes => { stderr += bytes.toString(); });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Native readiness deadline: ' + stdout + stderr));
      }, 2000);
      child.stdout.on('data', bytes => {
        stdout += bytes.toString();
        if (/^registered\r?\nwaiting\r?\n/m.test(stdout)) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        reject(new Error('Child closed during readiness: ' + code + '/' + signal + ' ' + stderr));
      });
    });
  });

  let pid: number | undefined;
  const spawn = jest.spyOn(childProcess, 'spawn');
  try {
    await owner.start();
    pid = fixture.process.pid;
    expect(pid).toBeDefined();
    expect(stdout.trim().split(/\r?\n/)).toEqual(['registered', 'waiting']);
    expect(exits).toEqual([]);
    const options = spawn.mock.calls.find(([executable]) => executable === binary)?.[2];
    expect(options).toBeDefined();
    expect(flagEntries(options?.env)).toEqual([[flagName, '3']]);
  } finally {
    spawn.mockRestore();
    await owner.stop();
  }
  expect(exits).toEqual([[0, null]]);
  await expect(closed).resolves.toEqual({ code: 0, signal: null });
  expect(stdout.trim().split(/\r?\n/)).toEqual(['registered', 'waiting', 'drain-complete']);
  expect(stderr).toBe('');
  expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  console.log(JSON.stringify({ pid, exits, stdout: stdout.trim(), stderr }));
});

nativeTest('a legacy Windows launch removes the inherited mixed-case stop registration', async () => {
  const port = Number(process.env.SAS_CORE_TEST_PORT);
  const binary = process.env.SAS_CORE_BIN;
  if (!binary || !Number.isInteger(port) || port < 12000 || port > 12999) {
    throw new Error('Run through the Windows core tier with the pinned native stop fixture');
  }
  expect(createHash('sha256').update(readFileSync(binary)).digest('hex')).toBe(nativeFixtureSha256);
  const owner = new EngineTestClient(port, true, binary);
  const fixture = owner as unknown as FixtureReadiness;
  let stderr = '';
  let pid: number | undefined;
  jest.spyOn(fixture, 'connect').mockResolvedValue(undefined);
  jest.spyOn(fixture, 'waitForReady').mockImplementation(async () => {
    const child = fixture.process;
    pid = child.pid;
    child.stderr.on('data', bytes => { stderr += bytes.toString(); });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Legacy fixture did not exit')), 2000);
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        if (code === 23 && signal === null) resolve();
        else reject(new Error('Unexpected legacy fixture exit: ' + code + '/' + signal));
      });
    });
  });
  const spawn = jest.spyOn(childProcess, 'spawn');
  try {
    await owner.start();
    const options = spawn.mock.calls.find(([executable]) => executable === binary)?.[2];
    expect(options).toBeDefined();
    expect(flagEntries(options?.env)).toEqual([]);
    expect(stderr).toMatch(/^NotFound: Windows stop pipe was not registered/);
  } finally {
    spawn.mockRestore();
    await owner.stop();
  }
  expect(pid).toBeDefined();
  expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
});
