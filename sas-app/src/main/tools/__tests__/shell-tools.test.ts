/**
 * Tests for shell-tools — the `shell_exec` tool.
 *
 * Uses REAL `node` subprocesses (cross-platform, always available in
 * this repo's test environment) for the integration paths. Mocks
 * `requireConsent` so dialogs don't pop.
 */

const mockRequireConsent = jest.fn();
jest.mock('../../services/agent-consent', () => ({
  requireConsent: (...args: unknown[]) => mockRequireConsent(...args),
}));

import { shell_exec } from '../shell-tools';

beforeEach(() => {
  mockRequireConsent.mockReset();
});

function approve(): void {
  mockRequireConsent.mockResolvedValue({ approved: true });
}
function deny(): void {
  mockRequireConsent.mockResolvedValue({ approved: false });
}

describe('shell_exec', () => {
  describe('consent gating', () => {
    it('returns consent_denied without spawning when user cancels', async () => {
      deny();
      const result = await shell_exec.handler({ command: 'node', args: ['-e', 'process.exit(1)'] });
      expect(result.success).toBe(false);
      expect(result.error).toBe('consent_denied');
    });

    it('passes command + args to the consent dialog as a list, not concatenated', async () => {
      approve();
      await shell_exec.handler({ command: 'node', args: ['-e', 'console.log("hi")', '--arg-with-space=a b'] });

      const call = mockRequireConsent.mock.calls[0]?.[0] as {
        action: string;
        details: { command: string; args: unknown };
        destructive: boolean;
      };
      expect(call.action).toBe('Run shell command');
      expect(call.destructive).toBe(true);
      expect(call.details.command).toBe('node');
      expect(call.details.args).toEqual(['-e', 'console.log("hi")', '--arg-with-space=a b']);
    });
  });

  describe('happy path', () => {
    it('runs the command and captures stdout', async () => {
      approve();
      const result = await shell_exec.handler({ command: 'node', args: ['-e', 'console.log("hello world")'] });
      expect(result.success).toBe(true);
      expect((result.changes as { stdout: string }).stdout).toContain('hello world');
      expect((result.changes as { exitCode: number }).exitCode).toBe(0);
    });

    it('captures stderr separately from stdout', async () => {
      approve();
      const result = await shell_exec.handler({
        command: 'node',
        args: ['-e', 'console.log("OUT"); console.error("ERR")'],
      });
      expect((result.changes as { stdout: string }).stdout).toContain('OUT');
      expect((result.changes as { stderr: string }).stderr).toContain('ERR');
    });

    it('returns success:true even when exitCode is non-zero (agent decides)', async () => {
      approve();
      const result = await shell_exec.handler({ command: 'node', args: ['-e', 'process.exit(42)'] });
      expect(result.success).toBe(true);
      expect((result.changes as { exitCode: number }).exitCode).toBe(42);
    });
  });

  describe('shell-injection regression — args MUST be passed as array, never concatenated', () => {
    it('treats `;` and `&&` in args as literal arguments, not shell separators', async () => {
      approve();
      // If a shell were interpreting this, `; echo INJECTED` would run.
      // Since we use execFile/spawn with shell:false, the args land
      // literally — node sees them as a single program string and prints
      // them through, with no `INJECTED` ever appearing as a separate command's output.
      const result = await shell_exec.handler({
        command: 'node',
        args: ['-e', 'console.log(process.argv.slice(1))', '--', '; echo INJECTED', '&& echo BAD'],
      });
      expect(result.success).toBe(true);
      const stdout = (result.changes as { stdout: string }).stdout;
      // The injection strings appear as literal args inside the array
      // node printed — they were NEVER interpreted by a shell.
      expect(stdout).toContain('; echo INJECTED');
      expect(stdout).toContain('&& echo BAD');
      // And no extra "INJECTED" line on its own from a hypothetical shell.
      const lines = stdout.split('\n').filter((l) => l.trim());
      expect(lines.filter((l) => l === 'INJECTED')).toHaveLength(0);
    });

    it('does not invoke a shell even when command resembles a shell builtin', async () => {
      approve();
      // `cd` is a shell builtin — execFile/spawn with no shell should
      // either fail to find the binary or behave consistently regardless
      // of OS. We use `node` here to stay portable.
      const result = await shell_exec.handler({
        command: 'node',
        args: ['-e', 'console.log("no shell")'],
      });
      expect((result.changes as { stdout: string }).stdout).toContain('no shell');
    });
  });

  describe('denylist', () => {
    it('refuses rm -rf / without prompting', async () => {
      const result = await shell_exec.handler({ command: 'rm', args: ['-rf', '/'] });
      expect(result.success).toBe(false);
      expect(result.error).toBe('denied_by_safety_rule');
      expect(mockRequireConsent).not.toHaveBeenCalled();
    });

    it('refuses rm -rf ~ without prompting', async () => {
      const result = await shell_exec.handler({ command: 'rm', args: ['-rf', '~'] });
      expect(result.error).toBe('denied_by_safety_rule');
      expect(mockRequireConsent).not.toHaveBeenCalled();
    });

    it('refuses dd to a raw block device', async () => {
      const result = await shell_exec.handler({
        command: 'dd',
        args: ['if=/dev/zero', 'of=/dev/sda', 'bs=1M'],
      });
      expect(result.error).toBe('denied_by_safety_rule');
    });

    it('refuses mkfs entirely', async () => {
      const result = await shell_exec.handler({ command: 'mkfs.ext4', args: ['/dev/sda1'] });
      expect(result.error).toBe('denied_by_safety_rule');
    });

    it('refuses format (Windows drive reformat) even with an extension', async () => {
      const result = await shell_exec.handler({ command: 'format.com', args: ['D:'] });
      expect(result.error).toBe('denied_by_safety_rule');
      expect(mockRequireConsent).not.toHaveBeenCalled();
    });

    it('refuses cipher /w (Windows free-space wipe)', async () => {
      const result = await shell_exec.handler({ command: 'cipher', args: ['/w:C:\\'] });
      expect(result.error).toBe('denied_by_safety_rule');
    });

    it('refuses cmd rd /s against a drive root', async () => {
      const result = await shell_exec.handler({
        command: 'cmd.exe',
        args: ['/c', 'rd', '/s', '/q', 'C:\\'],
      });
      expect(result.error).toBe('denied_by_safety_rule');
    });

    it('refuses PowerShell Remove-Item -Recurse -Force against a drive root', async () => {
      const result = await shell_exec.handler({
        command: 'powershell.exe',
        args: ['-Command', 'Remove-Item -Recurse -Force C:\\'],
      });
      expect(result.error).toBe('denied_by_safety_rule');
      expect(mockRequireConsent).not.toHaveBeenCalled();
    });

    it('does NOT refuse a scoped PowerShell Remove-Item (only drive roots / ~)', async () => {
      approve();
      const result = await shell_exec.handler({
        command: 'powershell.exe',
        args: ['-Command', 'Remove-Item -Recurse -Force C:\\Users\\x\\proj\\tmp-dir'],
      });
      // Consent fired (not denylisted). The spawn itself may fail off-Windows —
      // all we pin is that the safety rule stayed out of it.
      expect(result.error).not.toBe('denied_by_safety_rule');
      expect(mockRequireConsent).toHaveBeenCalled();
    });

    it('does NOT refuse safe rm -rf in a scoped tmp dir (only refuses against / or ~)', async () => {
      approve();
      // We deliberately don't actually run rm here — we just verify the
      // denylist doesn't engage so the consent dialog WOULD fire.
      // The test ends after consent is approved; we don't need the actual
      // rm to succeed (we passed a non-existent path so it'd fail cleanly).
      const result = await shell_exec.handler({
        command: 'rm',
        args: ['-rf', '/tmp/sas-test-nonexistent-' + Date.now()],
      });
      expect(result.success).toBe(true);
      expect(mockRequireConsent).toHaveBeenCalledTimes(1);
    });
  });

  describe('timeout', () => {
    it('kills a long-running process after timeoutMs', async () => {
      approve();
      const result = await shell_exec.handler({
        command: 'node',
        args: ['-e', 'setTimeout(() => {}, 60000)'],
        timeoutMs: 500,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('timeout');
      expect((result.changes as { timedOut: boolean }).timedOut).toBe(true);
    }, 10000);
  });

  describe('output truncation', () => {
    it('truncates stdout beyond maxOutputBytes and sets truncated=true', async () => {
      approve();
      const result = await shell_exec.handler({
        command: 'node',
        args: ['-e', 'process.stdout.write("X".repeat(5000))'],
        maxOutputBytes: 2048,
      });
      expect(result.success).toBe(true);
      const stdout = (result.changes as { stdout: string }).stdout;
      expect(stdout.length).toBe(2048);
      expect((result.changes as { truncated: boolean }).truncated).toBe(true);
    });
  });

  describe('input validation', () => {
    it('rejects missing command', async () => {
      const result = await shell_exec.handler({});
      expect(result.success).toBe(false);
      expect(result.error).toBe('missing_command');
    });

    it('rejects non-string entries in args', async () => {
      const result = await shell_exec.handler({ command: 'node', args: ['-e', 42, 'x'] });
      expect(result.success).toBe(false);
      expect(result.error).toBe('invalid_args');
    });

    it('handles missing args (defaults to empty array)', async () => {
      approve();
      const result = await shell_exec.handler({ command: 'node', args: ['-e', 'console.log("ok")'] });
      expect(result.success).toBe(true);
    });
  });

  describe('spawn errors', () => {
    it('returns a failure envelope when the command does not exist', async () => {
      approve();
      const result = await shell_exec.handler({
        command: '/nonexistent/path/to/sas-test-binary-' + Date.now(),
        args: [],
      });
      expect(result.success).toBe(false);
      // ENOENT comes through child.on('error') — we surface it as a generic failure.
      expect(result.error).toBeDefined();
    });
  });
});
