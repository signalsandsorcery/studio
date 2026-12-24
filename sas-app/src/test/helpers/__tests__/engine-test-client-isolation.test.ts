/**
 * S-305 — EngineTestClient refuses to spawn a test engine under the real home (a bare
 * `jest --config jest.core.config.js`, around `npm run test:core`), BEFORE it spawns anything;
 * isolated, it spawns with SAS_REQUIRE_ISOLATED_HOME=1 + SAS_EXIT_WITH_PARENT=1. It has no default
 * binary: without one it refuses before spawning. `spawn` is mocked: no engine ever starts here.
 */
import { EventEmitter } from 'events';
import * as os from 'os';
import * as path from 'path';

import type { SpawnOptions } from 'child_process';

const spawnCalls: Array<{ binary: string; args: readonly string[]; options: SpawnOptions }> = [];

jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return {
    ...actual,
    spawn: (binary: string, args: readonly string[], options: SpawnOptions) => {
      spawnCalls.push({ binary, args, options });
      // A process that has already exited: start() then fails fast instead of waiting for a port.
      const proc = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; exitCode: number; kill: () => boolean };
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.exitCode = 1;
      proc.kill = (): boolean => true;
      return proc;
    },
  };
});

import { EngineTestClient } from '../../../__tests__/integration/core/engine-test-client';
import { onlyOn } from '../not-on-windows';

/** A port nothing listens on (the client probes it before spawning). */
const PORT = 19931;
const KEYS = ['HOME', 'CFFIXED_USER_HOME', 'SAS_REQUIRE_ISOLATED_HOME', 'SAS_EXIT_WITH_PARENT'] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  spawnCalls.length = 0;
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  jest.restoreAllMocks();
});

const itDarwin = onlyOn('darwin', 'the scratch home it checks is macOS\'s');

itDarwin('under the real home: refuses before spawning, and says how to run the tier', async () => {
  process.env.HOME = os.userInfo().homedir;
  delete process.env.CFFIXED_USER_HOME;
  const client = new EngineTestClient(PORT, true, '/nonexistent/sas-audio-engine');
  await expect(client.start()).rejects.toThrow(/Refusing to spawn a test engine: HOME=[^ ]+ is your real home[\s\S]*npm run test:core/);
  expect(spawnCalls).toHaveLength(0);
});

itDarwin('HOME + CFFIXED_USER_HOME on a scratch home: spawns, with the engine-side guard and exit-with-parent on', async () => {
  const scratch = path.join(os.tmpdir(), 's305-scratch-home');
  process.env.HOME = scratch;
  process.env.CFFIXED_USER_HOME = scratch;
  const client = new EngineTestClient(PORT, true, '/nonexistent/sas-audio-engine');
  // The mocked process has "exited", so the client refuses to adopt whatever listens on the port.
  await expect(client.start()).rejects.toThrow(/exited with code 1 before becoming ready/);
  expect(spawnCalls).toHaveLength(1);
  expect(spawnCalls[0].args).toEqual(['--port', String(PORT), '--use-dummy-device']);
  expect(spawnCalls[0].options.env).toMatchObject({
    HOME: scratch,
    CFFIXED_USER_HOME: scratch,
    SAS_REQUIRE_ISOLATED_HOME: '1',
    SAS_EXIT_WITH_PARENT: '1',
  });
});

itDarwin('no binary given: refuses before spawning, naming the core tier (there is no default engine binary)', async () => {
  const scratch = path.join(os.tmpdir(), 's305-scratch-home');
  process.env.HOME = scratch;
  process.env.CFFIXED_USER_HOME = scratch;
  const client = new EngineTestClient(PORT, true);
  await expect(client.start()).rejects.toThrow(/no engine binary to spawn[\s\S]*npm run test:core -- --core-bin/);
  expect(spawnCalls).toHaveLength(0);
});

it('attaching to an engine someone else spawned is not gated (nothing is spawned)', () => {
  expect(() => EngineTestClient.attach(PORT)).not.toThrow();
  expect(spawnCalls).toHaveLength(0);
});
