import { main } from '../sas';
import { ApiClient } from '../api-client';

// Spy on stdout/stderr so we can assert on CLI output
function captureIO(): { stdout: string; stderr: string; restore: () => void } {
  const state = { stdout: '', stderr: '' };
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);

  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    state.stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stdout.write;

  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    state.stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString();
    return true;
  }) as typeof process.stderr.write;

  return {
    get stdout() { return state.stdout; },
    get stderr() { return state.stderr; },
    restore: () => {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    },
  };
}

describe('sas CLI dispatch', () => {
  let io: ReturnType<typeof captureIO>;
  let listActions: jest.SpyInstance;
  let execute: jest.SpyInstance;
  let health: jest.SpyInstance;

  beforeEach(() => {
    io = captureIO();
    listActions = jest.spyOn(ApiClient.prototype, 'listActions').mockResolvedValue([
      {
        name: 'scene_create',
        description: 'Create a new scene',
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string', description: 'Scene name' } },
          required: ['name'],
        },
      },
      {
        name: 'set_tempo',
        description: 'Set the project BPM',
        inputSchema: {
          type: 'object',
          properties: { bpm: { type: 'number' } },
          required: ['bpm'],
        },
      },
    ]);
    execute = jest.spyOn(ApiClient.prototype, 'execute').mockResolvedValue({
      success: true,
      action: 'scene_create',
      message: 'Created scene',
      changes: { sceneId: 'abc-123', name: 'Verse' },
    });
    health = jest.spyOn(ApiClient.prototype, 'health').mockResolvedValue({
      status: 'ok',
      timestamp: '2026-04-14T00:00:00Z',
    });
  });

  afterEach(() => {
    io.restore();
    jest.restoreAllMocks();
  });

  describe('top-level', () => {
    it('prints help when invoked with no args', async () => {
      const code = await main([]);
      expect(code).toBe(0);
      expect(io.stdout).toContain('Signals & Sorcery Studio CLI');
      expect(io.stdout).toContain('USAGE');
    });

    it('prints help on --help', async () => {
      const code = await main(['--help']);
      expect(code).toBe(0);
      expect(io.stdout).toContain('Signals & Sorcery Studio CLI');
    });
  });

  describe('health', () => {
    it('prints the health payload as JSON and exits 0', async () => {
      const code = await main(['health']);
      expect(code).toBe(0);
      expect(health).toHaveBeenCalled();
      expect(JSON.parse(io.stdout)).toEqual({
        status: 'ok',
        timestamp: '2026-04-14T00:00:00Z',
      });
    });
  });

  describe('list-actions', () => {
    it('prints JSON array of {name, description} by default', async () => {
      const code = await main(['list-actions']);
      expect(code).toBe(0);
      const parsed = JSON.parse(io.stdout);
      expect(parsed).toEqual([
        { name: 'scene_create', description: 'Create a new scene' },
        { name: 'set_tempo', description: 'Set the project BPM' },
      ]);
    });

    it('prints human-readable output with --pretty', async () => {
      const code = await main(['--pretty', 'list-actions']);
      expect(code).toBe(0);
      expect(io.stdout).toContain('scene_create');
      expect(io.stdout).toContain('Create a new scene');
    });
  });

  describe('help <action>', () => {
    it('prints per-action help', async () => {
      const code = await main(['help', 'scene_create']);
      expect(code).toBe(0);
      expect(io.stdout).toContain('scene_create');
      expect(io.stdout).toContain('--name <string> (required)');
      expect(io.stdout).toContain('Scene name');
    });

    it('exits 1 on unknown action', async () => {
      const code = await main(['help', 'nope']);
      expect(code).toBe(1);
      expect(io.stderr).toContain('unknown action');
    });
  });

  describe('action dispatch', () => {
    it('invokes the action with parsed params and prints the result', async () => {
      const code = await main(['scene_create', '--name', 'Verse']);
      expect(code).toBe(0);
      expect(execute).toHaveBeenCalledWith('scene_create', { name: 'Verse' });
      const parsed = JSON.parse(io.stdout);
      expect(parsed.success).toBe(true);
      expect(parsed.changes.sceneId).toBe('abc-123');
    });

    it('coerces numeric params from the schema', async () => {
      await main(['set_tempo', '--bpm', '90']);
      expect(execute).toHaveBeenCalledWith('set_tempo', { bpm: 90 });
    });

    it('exits 1 when the action result reports success: false', async () => {
      execute.mockResolvedValueOnce({
        success: false,
        action: 'scene_create',
        message: 'Nope',
        error: 'something went wrong',
        suggestion: 'try again',
      });
      const code = await main(['scene_create', '--name', 'X']);
      expect(code).toBe(1);
    });

    it('exits 1 with helpful stderr on unknown action', async () => {
      const code = await main(['no_such_tool']);
      expect(code).toBe(1);
      expect(io.stderr).toContain('unknown action: no_such_tool');
      expect(io.stderr).toContain('list-actions');
    });

    it('S-871 P12: an action the listing left out prints the app\'s typed refusal, not "unknown action"', async () => {
      execute.mockResolvedValueOnce({
        success: false,
        action: 'recording_start',
        error: 'unsupported_in_core_project',
        message: 'Recording is coming in the next update. This preview cannot record audio or use the microphone yet.',
      });
      const code = await main(['recording_start']);
      expect(code).toBe(1);
      expect(execute).toHaveBeenCalledWith('recording_start', {});
      expect(io.stderr).not.toContain('unknown action');
      const parsed = JSON.parse(io.stdout);
      expect(parsed).toMatchObject({ success: false, error: 'unsupported_in_core_project' });
      expect(parsed.message).toContain('Recording is coming in the next update');
    });

    it('S-871 P12: any other answer for an unlisted name is still "unknown action"', async () => {
      execute.mockResolvedValueOnce({ success: false, error: 'UNKNOWN_TOOL', message: 'Unknown tool' });
      const code = await main(['no_such_tool']);
      expect(code).toBe(1);
      expect(io.stderr).toContain('unknown action: no_such_tool');
      expect(io.stdout).toBe('');
    });

    it('exits 2 on argument parsing failure', async () => {
      const code = await main(['set_tempo', '--bpm', 'fast']);
      expect(code).toBe(2);
      expect(io.stderr).toContain('number');
    });

    it('warns about unknown flags but still executes', async () => {
      await main(['scene_create', '--name', 'Verse', '--bogus', 'x']);
      expect(execute).toHaveBeenCalledWith('scene_create', { name: 'Verse', bogus: 'x' });
      expect(io.stderr).toContain('unknown flags');
    });

    it('--help on an action prints its help without executing', async () => {
      const code = await main(['scene_create', '--help']);
      expect(code).toBe(0);
      expect(execute).not.toHaveBeenCalled();
      expect(io.stdout).toContain('scene_create');
      expect(io.stdout).toContain('--name');
    });
  });

  describe('error handling', () => {
    it('returns exit 1 when the API is unreachable', async () => {
      listActions.mockRejectedValueOnce(new Error('Cannot reach S&S API'));
      const code = await main(['scene_create', '--name', 'Verse']);
      expect(code).toBe(1);
      expect(io.stderr).toContain('Cannot reach S&S API');
    });

    it('--quiet suppresses error output', async () => {
      listActions.mockRejectedValueOnce(new Error('Cannot reach S&S API'));
      const code = await main(['--quiet', 'scene_create', '--name', 'Verse']);
      expect(code).toBe(1);
      expect(io.stderr).toBe('');
    });
  });

  it('sends --idempotency-key with any action, without a warning', async () => {
    expect(await main(['set_tempo', '--bpm', '90', '--idempotency-key', 'k1'])).toBe(0);
    expect(execute).toHaveBeenCalledWith('set_tempo', { bpm: 90, idempotencyKey: 'k1' });
    expect(io.stderr).toBe('');
  });

  it('jobs wait asks again after a minute, as one request may not wait longer than five', async () => {
    const waitJob = jest.spyOn(ApiClient.prototype, 'waitJob').mockRejectedValueOnce(new Error('Job j timed out after 60000ms'))
      .mockResolvedValueOnce({ id: 'j', operation: 'export', status: 'completed', startedAt: '' });
    expect(await main(['jobs', 'wait', 'j', '--timeout', '600000'])).toBe(0);
    expect(waitJob.mock.calls).toEqual([['j', 60_000], ['j', 60_000]]);
    waitJob.mockRejectedValueOnce(new Error('Job j not found'));
    expect(await main(['jobs', 'wait', 'j'])).toBe(1);
  });

  it('status says what runs', async () => {
    jest.spyOn(ApiClient.prototype, 'status').mockResolvedValue({ api: { ok: true }, engine: { ok: false } });
    expect(await main(['status'])).toBe(0);
    expect(JSON.parse(io.stdout)).toEqual({ api: { ok: true }, engine: { ok: false } });
  });
});
