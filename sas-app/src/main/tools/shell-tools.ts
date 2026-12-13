/**
 * Shell exec tool — runs an external command on the host machine. Every
 * invocation is gated by `requireConsent()`; the user sees the command,
 * args (as a list, not a concatenated string), cwd, and timeout in a
 * modal before approving.
 *
 * Implementation discipline:
 *  - Uses `child_process.execFile` (NOT `exec`). Args are passed as an
 *    array; the OS receives them positionally. No shell interpreter is
 *    involved, so there is no shell-injection vector — even if the LLM
 *    tries to pass `; rm -rf /` as an arg, it lands as a literal arg to
 *    the named command. The consent dialog is the user-facing line of
 *    defense; the args-as-array discipline is the technical one.
 *  - A small denylist short-circuits obviously-malicious commands
 *    (fork bombs, `rm -rf /`, `dd` over devices) before any consent
 *    prompt fires. Belt-and-braces.
 *  - 30 s default timeout (mirrors `audio-bridge-tools.ts`). Killable
 *    via SIGKILL.
 *  - Output capped at 1 MB; stdout/stderr beyond that is truncated and
 *    a `truncated: true` flag returned.
 */

import path from 'path';
import os from 'os';
import type { OperationResult, ToolDefinition } from '../../shared/types/tool-registry.types';
import { requireConsent } from '../services/agent-consent';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MB
const ABSOLUTE_TIMEOUT_MS = 10 * 60 * 1000; // 10 min upper bound

/**
 * Tiny pre-consent denylist. The consent dialog is the primary defense —
 * the user reads the args and approves. This list catches the few
 * patterns where even APPROVING would be a strong sign of a hijacked
 * agent (or a user clicking "OK" without reading).
 *
 * Patterns are evaluated against the full args array joined with spaces
 * for substring match. Order matters; first match wins.
 */
// On Windows, .cmd/.bat shims (npm, npx, gh…) cannot be spawned without a
// shell (Node refuses post-CVE-2024-27980) — "not on PATH" would mislead the
// agent, because the shim IS on PATH.
const SPAWN_FAIL_SUGGESTION =
  process.platform === 'win32'
    ? 'Check that the command is on PATH or pass an absolute path. Note: .cmd/.bat shims (npm, npx, gh) cannot be run directly here — invoke the underlying .exe, e.g. run node with the target script path.'
    : 'Check that the command is on PATH or pass an absolute path.';

// PowerShell one-liner that recursively force-deletes a drive root or `~`.
const POWERSHELL_ROOT_WIPE =
  /remove-item\b(?=.*-recurse)(?=.*-force).*\s['"]?([a-z]:[\\/]|~)['"]?(\s|$)/i;

const DENY_PATTERNS: ReadonlyArray<{ command: string; argMatchers: RegExp[]; reason: string }> = [
  {
    command: 'rm',
    argMatchers: [/(^|\s)-[rRfF]+.*\s(\/|~)(\s|$)/, /(^|\s)-[rRfF]+\s+(\/|~)\s*$/],
    reason: 'Refusing rm -rf against / or ~ (catastrophic deletion).',
  },
  {
    command: 'dd',
    argMatchers: [/of=\/dev\/(disk|sd[a-z]|nvme|hd)/],
    reason: 'Refusing dd to a raw block device (disk-destroying).',
  },
  {
    command: 'mkfs',
    argMatchers: [/.*/],
    reason: 'Refusing mkfs (filesystem reformatting).',
  },
  {
    command: ':',
    argMatchers: [/\(\)\{\s*:\|:\s*&\s*\}/],
    reason: 'Refusing fork bomb.',
  },
  // Windows equivalents of the catastrophic-deletion class above.
  {
    command: 'format',
    argMatchers: [/.*/],
    reason: 'Refusing format (drive reformatting).',
  },
  {
    command: 'cipher',
    argMatchers: [/(^|\s)\/w/i],
    reason: 'Refusing cipher /w (wipes disk free space).',
  },
  {
    command: 'cmd',
    argMatchers: [
      /(^|\s)(rd|rmdir)\s+\/s.*\s[a-z]:[\\/]?(\s|$)/i,
      /(^|\s)del\s+(?=.*\/s).*\s[a-z]:[\\/](\s|$)/i,
    ],
    reason: 'Refusing recursive delete of a drive root via cmd.',
  },
  {
    command: 'powershell',
    argMatchers: [POWERSHELL_ROOT_WIPE],
    reason: 'Refusing Remove-Item -Recurse -Force against a drive root.',
  },
  {
    command: 'pwsh',
    argMatchers: [POWERSHELL_ROOT_WIPE],
    reason: 'Refusing Remove-Item -Recurse -Force against a drive root.',
  },
];

function checkDenylist(command: string, args: readonly string[]): string | null {
  // Strip Windows executable extensions so `format.com` / `powershell.exe`
  // match their rules.
  const baseCommand = path
    .basename(command)
    .toLowerCase()
    .replace(/\.(exe|com|bat|cmd)$/, '');
  const argString = args.join(' ');
  for (const rule of DENY_PATTERNS) {
    // mkfs.ext4, mkfs.fat, etc. — match any variant by prefix. Other rules
    // require exact basename match.
    const matchesCommand =
      rule.command === 'mkfs' ? baseCommand.startsWith('mkfs') : rule.command === baseCommand;
    if (!matchesCommand) continue;
    for (const m of rule.argMatchers) {
      if (m.test(argString)) return rule.reason;
    }
  }
  return null;
}

function resolveCwd(p: unknown): string | undefined {
  if (typeof p !== 'string' || p.length === 0) return undefined;
  if (p === '~') return os.homedir();
  // Accept `~\` too — Windows agents/users write both separators.
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

export const shell_exec: ToolDefinition = {
  name: 'shell_exec',
  // S-392: the consent class the registry gate checks (SAS_HEADLESS_CONSENT / grants); the modal below is unchanged.
  consentClass: 'shell',
  cli: {
    command: 'shell exec',
    examples: [
      // S-135: --json-body carries the params (--json is the global "print JSON" switch).
      'sas run shell_exec --json-body \'{"command":"ffmpeg","args":["-version"]}\'',
      'sas run shell_exec --json-body \'{"command":"brew","args":["install","ffmpeg"]}\'',
    ],
  },
  description: `Run an external command on the user's machine, gated by a consent dialog. Uses execFile (no shell interpreter) — args are passed positionally as an array, never concatenated into a string. The user sees the command, args, cwd, and timeout in a modal and clicks Allow or Cancel.

WHEN TO USE: User wants to invoke an external tool ("convert this WAV to MP3 with ffmpeg", "install ffmpeg", "run my custom script"). The agent picks the command + args; the user explicitly approves each call.
WHEN NOT TO USE: For S&S audio operations (use process_audio, export_audio). For file reads/writes (use fs_read_file / fs_write_file). For shell pipelines or redirects — they aren't supported because we don't use a shell. If the user really needs a pipe, run the upstream command, capture stdout, and feed it into a second shell_exec call.
INPUTS: command="ffmpeg" (required — name on PATH or absolute path). args=["-i","in.wav","out.mp3"] (optional array of strings; default []). cwd="~/Music" (optional). timeoutMs=30000 (optional, max ${ABSOLUTE_TIMEOUT_MS / 1000}s). maxOutputBytes=${DEFAULT_MAX_OUTPUT_BYTES} (optional).
OUTPUTS: success → { changes: { command, args, cwd?, exitCode, stdout, stderr, durationMs, truncated } }. exitCode !== 0 still returns success:true with the exit code — the agent decides whether to retry. Failure → { error: 'consent_denied' } when user cancels, { error: 'denied_by_safety_rule' } for denylisted patterns, { error: 'timeout' } when the process is killed.`,
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Executable name (on PATH) or absolute path.' },
      args: { type: 'array', items: { type: 'string' }, description: 'Args as a list. No shell interpretation.' },
      cwd: { type: 'string', description: 'Working directory. Supports ~ for home dir.' },
      timeoutMs: { type: 'number', description: `Timeout in ms (default ${DEFAULT_TIMEOUT_MS}, max ${ABSOLUTE_TIMEOUT_MS}).` },
      maxOutputBytes: { type: 'number', description: `Max bytes of combined stdout+stderr (default ${DEFAULT_MAX_OUTPUT_BYTES}).` },
    },
    required: ['command'],
  },
  async handler(params): Promise<OperationResult> {
    const command = params.command;
    if (typeof command !== 'string' || command.length === 0) {
      return {
        success: false,
        action: 'shell_exec',
        message: 'shell_exec requires a non-empty string command',
        error: 'missing_command',
      };
    }
    const rawArgs = params.args;
    const args: string[] = Array.isArray(rawArgs)
      ? rawArgs.filter((a): a is string => typeof a === 'string')
      : [];
    if (Array.isArray(rawArgs) && args.length !== rawArgs.length) {
      return {
        success: false,
        action: 'shell_exec',
        message: 'shell_exec: every entry in args must be a string',
        error: 'invalid_args',
        suggestion: 'Pass args as an array of strings. Numbers should be stringified first.',
      };
    }
    const cwd = resolveCwd(params.cwd);
    const timeoutMs = clampInt(params.timeoutMs, 100, ABSOLUTE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    const maxOutputBytes = clampInt(params.maxOutputBytes, 1024, 100 * 1024 * 1024, DEFAULT_MAX_OUTPUT_BYTES);

    const denyReason = checkDenylist(command, args);
    if (denyReason) {
      return {
        success: false,
        action: 'shell_exec',
        message: denyReason,
        error: 'denied_by_safety_rule',
        changes: { command, args },
        suggestion:
          'This command pattern is blocked even with user consent. If the user truly intends this, they must run it manually outside the chat-plugin.',
      };
    }

    const { approved } = await requireConsent({
      consentClass: 'shell',
      action: 'Run shell command',
      reason: 'The chat-plugin agent wants to run an external command on your machine.',
      details: {
        command,
        args,
        cwd: cwd ?? '(current process cwd)',
        timeoutMs,
      },
      destructive: true,
    });
    if (!approved) {
      return {
        success: false,
        action: 'shell_exec',
        message: `User denied consent to run ${command}`,
        error: 'consent_denied',
        changes: { command, args },
        suggestion:
          'The user clicked Cancel on the consent dialog. Explain what the command would do or pick a less invasive approach.',
      };
    }

    // S-487 (re-read N4): re-checked after the consent wait: a core project may have opened while the dialog was up.
    {
      const { corePackageWriteRefusal } = await import('../services/core-package-guard');
      const inside = corePackageWriteRefusal('shell_exec', params);
      if (inside) return inside;
    }
    return await runChildProcess({ command, args, cwd, timeoutMs, maxOutputBytes });
  },
};

/**
 * Spawn the process, accumulate output up to a cap, return a result.
 * Separate from the handler so tests can mock it.
 */
async function runChildProcess(req: {
  command: string;
  args: readonly string[];
  cwd: string | undefined;
  timeoutMs: number;
  maxOutputBytes: number;
}): Promise<OperationResult> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { spawn } = require('child_process') as typeof import('child_process');
  const start = Date.now();

  return new Promise<OperationResult>((resolve) => {
    let child;
    try {
      child = spawn(req.command, [...req.args], {
        cwd: req.cwd,
        // shell: false is the default for spawn — no shell interpretation.
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      resolve({
        success: false,
        action: 'shell_exec',
        message: `Failed to spawn ${req.command}`,
        error: err instanceof Error ? err.message : String(err),
        suggestion: SPAWN_FAIL_SUGGESTION,
      });
      return;
    }

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let truncated = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < req.maxOutputBytes) {
        const remaining = req.maxOutputBytes - stdoutBytes;
        if (chunk.length <= remaining) {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        } else {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes = req.maxOutputBytes;
          truncated = true;
        }
      } else {
        truncated = true;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < req.maxOutputBytes) {
        const remaining = req.maxOutputBytes - stderrBytes;
        if (chunk.length <= remaining) {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        } else {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes = req.maxOutputBytes;
          truncated = true;
        }
      } else {
        truncated = true;
      }
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, req.timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        success: false,
        action: 'shell_exec',
        message: `Process error running ${req.command}`,
        error: err.message,
        suggestion: SPAWN_FAIL_SUGGESTION,
      });
    });

    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      const durationMs = Date.now() - start;
      const stdout = Buffer.concat(stdoutChunks).toString('utf-8');
      const stderr = Buffer.concat(stderrChunks).toString('utf-8');

      if (timedOut) {
        resolve({
          success: false,
          action: 'shell_exec',
          message: `${req.command} timed out after ${req.timeoutMs}ms`,
          error: 'timeout',
          changes: {
            command: req.command,
            args: req.args,
            cwd: req.cwd ?? null,
            stdout,
            stderr,
            durationMs,
            truncated,
            timedOut: true,
          },
          suggestion: 'Pass a larger timeoutMs (max 600000) or break the command into smaller steps.',
        });
        return;
      }

      // Non-zero exit is still "success" from the tool's point of view —
      // the agent ran the command, the user approved, the process
      // returned. The agent decides what to do based on exitCode.
      resolve({
        success: true,
        action: 'shell_exec',
        message:
          exitCode === 0
            ? `${req.command} exited 0 in ${durationMs}ms`
            : `${req.command} exited ${exitCode ?? `signal=${signal}`} in ${durationMs}ms`,
        changes: {
          command: req.command,
          args: req.args,
          cwd: req.cwd ?? null,
          exitCode: exitCode ?? null,
          signal: signal ?? null,
          stdout,
          stderr,
          durationMs,
          truncated,
        },
      });
    });
  });
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  const i = Math.floor(n);
  if (i < min) return min;
  if (i > max) return max;
  return i;
}

export const shellTools: ToolDefinition[] = [shell_exec];
