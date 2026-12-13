/**
 * Subprocess driver for the compiled `sas` CLI binary.
 *
 * Invokes `node dist/index.js <args>` against the test server's port.
 * Returns stdout / stderr / exit code so tests can assert on the same
 * surface a real user sees. Tests are responsible for ensuring the CLI
 * is built first — the `runSas` helper validates `dist/index.js` exists
 * and prints a clear hint otherwise.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const CLI_ROOT = path.resolve(__dirname, '..', '..', '..');
const CLI_BIN = path.join(CLI_ROOT, 'dist', 'index.js');

export interface RunSasOptions {
  /** Port the test server is listening on. */
  port: number;
  /** Host. Defaults to 127.0.0.1. */
  host?: string;
  /** Extra env vars (merged on top of process.env). */
  env?: NodeJS.ProcessEnv;
  /** Subprocess timeout in ms. Default 15s. */
  timeoutMs?: number;
}

export interface RunSasResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Asserts the CLI bundle exists and is executable. Throws with a clear
 * suggestion if not — the e2e suite needs the compiled binary, not the
 * .ts source.
 */
export function ensureCliBuilt(): void {
  if (!fs.existsSync(CLI_BIN)) {
    throw new Error(
      `[e2e] sas-cli is not built. Run \`cd ${CLI_ROOT} && npm run build\` first.`,
    );
  }
}

export async function runSas(
  args: ReadonlyArray<string>,
  opts: RunSasOptions,
): Promise<RunSasResult> {
  ensureCliBuilt();

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: '1',
    ...(opts.env ?? {}),
  };

  // The CLI reads --host / --port as global Commander options. Inject them
  // as the first args so subcommand parsing still works.
  const hostFlag = ['--host', opts.host ?? '127.0.0.1'];
  const portFlag = ['--port', String(opts.port)];
  const fullArgs = [...hostFlag, ...portFlag, ...args];

  return new Promise<RunSasResult>((resolve, reject) => {
    const child = spawn('node', [CLI_BIN, ...fullArgs], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`[e2e] sas ${args.join(' ')} timed out after ${opts.timeoutMs ?? 15_000}ms`));
    }, opts.timeoutMs ?? 15_000);

    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 0, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Run sas with `--json` and parse stdout. Throws if the CLI emits
 * non-JSON or the exit code is unexpected.
 */
export async function runSasJson<T = unknown>(
  args: ReadonlyArray<string>,
  opts: RunSasOptions & { expectExit?: number },
): Promise<{ envelope: T; exitCode: number; stderr: string }> {
  const result = await runSas([...args, '--json'], opts);
  const expected = opts.expectExit ?? 0;
  if (result.exitCode !== expected) {
    throw new Error(
      `[e2e] expected exit ${expected}, got ${result.exitCode}.\nstderr:\n${result.stderr}\nstdout:\n${result.stdout}`,
    );
  }
  let parsed: T;
  try {
    parsed = JSON.parse(result.stdout) as T;
  } catch (err) {
    throw new Error(
      `[e2e] failed to parse JSON from \`sas ${args.join(' ')} --json\`: ${err instanceof Error ? err.message : String(err)}\nstdout:\n${result.stdout}`,
    );
  }
  return { envelope: parsed, exitCode: result.exitCode, stderr: result.stderr };
}
