/**
 * Tier 3: end-to-end integration tests for the `sas` CLI.
 *
 * Spins up the real `SASApiServer` against a mocked `ToolRegistry`, then
 * spawns the built `sas` binary as a child process pointed at that port.
 * Verifies:
 *   - exit codes (0 success, 2 tool failure, 3 conn refused)
 *   - human-mode rendering of the new "Next steps" / remediation blocks
 *   - JSON-mode envelope preservation (nextSteps + remediation pass through)
 *   - generated commands work after sas refresh
 *
 * The CLI binary is at `../sas-cli/dist/index.js`, built by the sibling
 * repo's `npm run build`. Tests skip if the binary isn't built.
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SASApiServer } from '../../main/api-server';

// --- ToolRegistry mock --------------------------------------------------
//
// The registry is a singleton so we mock it before importing the api-server.
// We expose the mocks at module scope so per-test setup can change behavior.

const mockListTools = jest.fn();
const mockExecute = jest.fn();
const mockHas = jest.fn();

jest.mock('../../main/services/tool-registry', () => ({
  ToolRegistry: {
    getInstance: () => ({
      listTools: mockListTools,
      execute: mockExecute,
      has: mockHas,
      isReadOnly: () => false,
      reloadsUi: () => true, // S-389 follow-up: the renderer-reload gate
    }),
  },
}));

// Stub the engine + project binding so /plan-for-goal can run without
// trying to reach a real audio engine. These can be overridden per-test.
const mockGetCurrentProject = jest.fn();
const mockGetSceneList = jest.fn();
const mockGetTrackList = jest.fn();

jest.mock('../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: () => mockGetCurrentProject(),
  },
}));

jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      getSceneList: () => mockGetSceneList(),
      getTrackList: () => mockGetTrackList(),
      onEvent: () => () => {},
    }),
}));

// --- Constants -----------------------------------------------------------

const TEST_PORT = 17656; // distinct from api-server.test.ts (17655)
const SAS_CLI_BIN = path.resolve(__dirname, '../../../../sas-cli/dist/index.js');
const SAS_CLI_AVAILABLE = fs.existsSync(SAS_CLI_BIN);

// --- Helpers -------------------------------------------------------------

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawn `sas` as a Node child process, force HOME to a temp dir so the
 * CLI's manifest cache doesn't clobber the developer's real `~/.sas`.
 */
function runCli(
  args: string[],
  opts: { homeDir?: string; timeoutMs?: number } = {}
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [SAS_CLI_BIN, ...args], {
      env: {
        ...process.env,
        HOME: opts.homeDir || process.env.HOME,
        // Windows os.homedir() reads USERPROFILE, not HOME — set both so the
        // temp-home redirection holds on every platform.
        USERPROFILE: opts.homeDir || process.env.USERPROFILE,
        // Force CLI to talk to the test API server.
        // (The CLI also accepts --host/--port flags; we use those below.)
        NO_COLOR: '1', // deterministic stdout
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out after ${opts.timeoutMs ?? 10000}ms`));
    }, opts.timeoutMs ?? 10000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// 127.0.0.1, not 'localhost': the api-server binds IPv4-only and Windows
// resolves localhost to ::1 first (the exact trap cli/api-client.ts fixed for
// the CLI default) — under load the fallback race intermittently ECONNREFUSEs.
const portArgs = ['--host', '127.0.0.1', '--port', String(TEST_PORT)];

// --- Suite ---------------------------------------------------------------

const describeOrSkip = SAS_CLI_AVAILABLE ? describe : describe.skip;

describeOrSkip('CLI end-to-end (Tier 3)', () => {
  let server: SASApiServer;
  let tmpHome: string;

  beforeAll((done) => {
    if (!SAS_CLI_AVAILABLE) {
      console.warn(
        `[CLI integration] Skipping suite — built CLI not found at ${SAS_CLI_BIN}. ` +
          'Run `cd sas-cli && npm run build` first.'
      );
      return done();
    }
    process.env.SAS_API_PORT = String(TEST_PORT);
    server = new SASApiServer();
    server.start();
    // Give the server a beat to bind.
    setTimeout(done, 200);
  });

  afterAll(() => {
    if (server) server.stop();
    delete process.env.SAS_API_PORT;
  });

  beforeEach(() => {
    // Per-test isolated HOME so the CLI's manifest cache lands somewhere safe.
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-int-'));
    mockListTools.mockReset();
    mockExecute.mockReset();
    mockHas.mockReset();
    mockGetCurrentProject.mockReset().mockReturnValue(null);
    mockGetSceneList.mockReset().mockResolvedValue({ ok: true, data: [] });
    mockGetTrackList.mockReset().mockResolvedValue({ ok: true, data: [] });
  });

  afterEach(() => {
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // ---------------------------------------------------------------------
  // Exit codes
  // ---------------------------------------------------------------------

  describe('exit codes', () => {
    it('returns 0 on a successful tool call', async () => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue({
        success: true,
        action: 'scene_create',
        message: 'Created scene: Verse',
        changes: { sceneId: 'abc' },
      });
      const r = await runCli([...portArgs, 'run', 'scene_create', '-p', 'name=Verse'], {
        homeDir: tmpHome,
      });
      expect(r.exitCode).toBe(0);
    });

    it('returns 2 when the tool itself failed', async () => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue({
        success: false,
        action: 'scene_create',
        message: 'oops',
        error: 'something broke',
      });
      const r = await runCli([...portArgs, 'run', 'scene_create'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(2);
    });

    it('returns 3 when the API server is unreachable', async () => {
      // Wrong port — nothing listening.
      const r = await runCli(['--host', 'localhost', '--port', '1', 'run', 'scene_create'], {
        homeDir: tmpHome,
      });
      expect(r.exitCode).toBe(3);
      expect(r.stderr.toLowerCase()).toContain('connection refused');
    });
  });

  // ---------------------------------------------------------------------
  // Rendering: success path with nextSteps
  // ---------------------------------------------------------------------

  describe('renders nextSteps from a successful tool call', () => {
    beforeEach(() => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue({
        success: true,
        action: 'scene_create',
        message: 'Created scene: Verse (4 bars)',
        changes: { sceneId: 'abc-1' },
        nextSteps: [
          {
            description: 'Compose tracks for this scene',
            cli: `sas run compose_scene --json '{"sceneId":"abc-1","description":"<style>"}'`,
            mcp: { tool: 'compose_scene', args: { sceneId: 'abc-1' } },
            priority: 'primary',
          },
          {
            description: 'Activate scene',
            cli: 'sas run scene_activate -p sceneId=abc-1',
            mcp: { tool: 'scene_activate', args: { sceneId: 'abc-1' } },
            priority: 'secondary',
          },
        ],
      });
    });

    it('prints the Next steps block in human mode', async () => {
      const r = await runCli([...portArgs, 'run', 'scene_create', '-p', 'name=Verse'], {
        homeDir: tmpHome,
      });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('Created scene: Verse (4 bars)');
      expect(r.stdout).toContain('Next steps:');
      expect(r.stdout).toContain('• Compose tracks for this scene');
      expect(r.stdout).toContain('sas run compose_scene');
      expect(r.stdout).toContain('• Activate scene');
      expect(r.stdout).toContain('sas run scene_activate -p sceneId=abc-1');
    });

    it('preserves nextSteps in --json mode', async () => {
      const r = await runCli([...portArgs, '--json', 'run', 'scene_create', '-p', 'name=Verse'], {
        homeDir: tmpHome,
      });
      expect(r.exitCode).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.success).toBe(true);
      expect(parsed.data.nextSteps[0].mcp.tool).toBe('compose_scene');
      expect(parsed.data.nextSteps[0].mcp.args.sceneId).toBe('abc-1');
      // Human-only block must NOT appear in JSON mode.
      expect(r.stdout).not.toContain('Next steps:');
    });
  });

  // ---------------------------------------------------------------------
  // Rendering: error path with remediation
  // ---------------------------------------------------------------------

  describe('renders remediation from a failed tool call', () => {
    beforeEach(() => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue({
        success: false,
        action: 'scene_create',
        message: 'Cannot scene create: no project is currently bound',
        error: 'No project bound',
        remediation: {
          reason: 'No project is bound to the assistant.',
          fix: 'Create or open a project first.',
          cli: 'sas run create_project -p name="My Set"',
          mcp: { tool: 'create_project', args: { name: 'My Set' } },
          category: 'no_project_bound',
        },
      });
    });

    it('prints the Reason / Fix / Try block in human mode', async () => {
      const r = await runCli([...portArgs, 'run', 'scene_create', '-p', 'name=Verse'], {
        homeDir: tmpHome,
      });
      expect(r.exitCode).toBe(2);
      expect(r.stderr).toContain('Error: No project bound');
      expect(r.stderr).toContain('Reason:');
      expect(r.stderr).toContain('No project is bound to the assistant.');
      expect(r.stderr).toContain('Fix:');
      expect(r.stderr).toContain('Create or open a project first.');
      expect(r.stderr).toContain('Try:');
      expect(r.stderr).toContain('sas run create_project');
    });

    it('preserves remediation.category in --json mode', async () => {
      const r = await runCli([...portArgs, '--json', 'run', 'scene_create'], {
        homeDir: tmpHome,
      });
      expect(r.exitCode).toBe(2);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.data.success).toBe(false);
      expect(parsed.data.remediation.category).toBe('no_project_bound');
      expect(parsed.data.remediation.mcp.tool).toBe('create_project');
    });
  });

  // ---------------------------------------------------------------------
  // Phase 3: prerequisite chain rendering
  // ---------------------------------------------------------------------

  describe('renders the prerequisite chain when remediation.prerequisiteChain is set', () => {
    beforeEach(() => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue({
        success: false,
        action: 'dsl_generate_midi',
        message: 'Cannot dsl generate midi: no project is currently bound',
        error: 'No project bound',
        remediation: {
          reason: 'No project is bound to the assistant.',
          fix: 'Create or open a project first.',
          cli: 'sas run create_project -p name="My Set"',
          mcp: { tool: 'create_project', args: { name: 'My Set' } },
          category: 'no_project_bound',
          goal: 'generate a bassline',
          prerequisiteChain: [
            {
              id: 'project_bound',
              status: 'missing',
              description: 'A bound project',
              observed: 'no project bound',
              cli: 'sas run create_project -p name="My Set"',
              mcp: { tool: 'create_project', args: { name: 'My Set' } },
            },
            {
              id: 'scene_active',
              status: 'missing',
              description: 'An active scene',
              observed: 'no project bound (cannot have an active scene)',
              cli: 'sas scene create "Verse"',
              mcp: { tool: 'scene_create', args: { name: 'Verse' } },
            },
            {
              id: 'track_exists',
              status: 'missing',
              description: 'A track in the active scene',
              observed: 'no tracks',
              cli: 'sas run dsl_track_create -p name=Bass -p role=bass',
              mcp: { tool: 'dsl_track_create', args: { name: 'Bass', role: 'bass' } },
            },
          ],
        },
      });
    });

    it('paints all three steps with status badges + a Next step pointer', async () => {
      const r = await runCli(
        [...portArgs, 'run', 'dsl_generate_midi', '-p', 'track=Bass'],
        { homeDir: tmpHome }
      );
      expect(r.exitCode).toBe(2);
      // Header line — references the goal verbatim
      expect(r.stderr).toContain('To "generate a bassline" you need (in order):');
      // Each step description appears
      expect(r.stderr).toContain('A bound project');
      expect(r.stderr).toContain('An active scene');
      expect(r.stderr).toContain('A track in the active scene');
      // The first non-satisfied step is highlighted
      expect(r.stderr).toContain('Next step:');
      expect(r.stderr).toContain('sas run create_project');
      // Self-bootstrapping plan-discovery footer
      expect(r.stderr).toContain('sas plan "generate a bassline"');
    });

    it('preserves the prereqChain shape in --json mode', async () => {
      const r = await runCli(
        [...portArgs, '--json', 'run', 'dsl_generate_midi', '-p', 'track=Bass'],
        { homeDir: tmpHome }
      );
      expect(r.exitCode).toBe(2);
      const parsed = JSON.parse(r.stdout);
      const chain = parsed.data.remediation.prerequisiteChain;
      expect(Array.isArray(chain)).toBe(true);
      expect(chain).toHaveLength(3);
      expect(chain.map((s: { id: string }) => s.id)).toEqual([
        'project_bound',
        'scene_active',
        'track_exists',
      ]);
      // MCP shape intact for agents
      expect(chain[0].mcp.tool).toBe('create_project');
    });
  });

  // ---------------------------------------------------------------------
  // Phase 4: sas plan <goal> command
  // ---------------------------------------------------------------------

  describe('sas plan <goal> --chain-only (Phase 4 legacy chain preview)', () => {
    it('returns the chain for "generate a bassline" without side effects', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const r = await runCli(
        [...portArgs, 'plan', '--chain-only', 'generate', 'a', 'bassline'],
        { homeDir: tmpHome }
      );
      // No project bound → at least one missing step → exit 1
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toContain('Plan for "generate a bassline"');
      expect(r.stdout).toContain('A bound project');
      expect(r.stdout).toContain('Next step:');
      // Side-effect-free: ToolRegistry.execute must not have been called.
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('exits 0 when every step is already satisfied', async () => {
      mockGetCurrentProject.mockReturnValue({
        id: 'p1',
        name: 'My Set',
        activeSceneId: 'scene-1',
      });
      mockGetSceneList.mockResolvedValue({
        ok: true,
        data: [{ id: 'scene-1', name: 'Verse', muted: false, solo: false, trackIds: [] }],
      });
      mockGetTrackList.mockResolvedValue({
        ok: true,
        data: [{ id: 't1', name: 'Bass', index: 0, muted: false, solo: false, volume: 0.5, pan: 0 }],
      });
      const r = await runCli(
        [...portArgs, 'plan', '--chain-only', 'play the scene'],
        { homeDir: tmpHome }
      );
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('Plan for "play the scene"');
      // dsl_play has 3 prereqs; with project + scene + track all set, all
      // should be satisfied → no "Next step" line.
      expect(r.stdout).not.toContain('Next step:');
    });

    it('returns the structured chain in --json mode', async () => {
      mockGetCurrentProject.mockReturnValue(null);
      const r = await runCli(
        [...portArgs, '--json', 'plan', '--chain-only', 'generate', 'a', 'bassline'],
        { homeDir: tmpHome }
      );
      const parsed = JSON.parse(r.stdout);
      expect(parsed.success).toBe(true);
      expect(parsed.data.tool).toBe('dsl_generate_midi');
      expect(parsed.data.role).toBe('bass');
      expect(Array.isArray(parsed.data.prerequisiteChain)).toBe(true);
      expect(parsed.data.prerequisiteChain.length).toBeGreaterThan(0);
      // First step should be project_bound (head of chain).
      expect(parsed.data.prerequisiteChain[0].id).toBe('project_bound');
      expect(parsed.data.prerequisiteChain[0].mcp.tool).toBeTruthy();
    });
  });

  // ---------------------------------------------------------------------
  // sas refresh + generated commands
  // ---------------------------------------------------------------------

  describe('sas refresh + generated commands', () => {
    beforeEach(() => {
      mockListTools.mockReturnValue([
        {
          name: 'scene_create',
          description: 'Create a scene',
          inputSchema: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
          },
          cli: {
            command: 'scene create',
            examples: ['sas scene create "Verse"'],
          },
        },
      ]);
    });

    it('writes the manifest to ~/.sas/actions-manifest.json', async () => {
      const r = await runCli([...portArgs, 'refresh'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toMatch(/Refreshed manifest: 1 tool/);
      const manifestPath = path.join(tmpHome, '.sas', 'actions-manifest.json');
      expect(fs.existsSync(manifestPath)).toBe(true);
      const data = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
      expect(data.actions[0].name).toBe('scene_create');
    });

    it('list-actions annotates surface as [hand-written] for built-in scene create', async () => {
      // First refresh so the manifest is present in tmpHome.
      const refresh = await runCli([...portArgs, 'refresh'], { homeDir: tmpHome });
      expect(refresh.exitCode).toBe(0);
      // `list-actions` defaults to including deferred actions; legacy `--all`
      // flag was renamed to its inverse (`--core-only`) when the default
      // flipped, so we just call the bare command.
      const r = await runCli([...portArgs, 'list-actions'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(0);
      // `sas scene create` IS hand-written in the CLI; the annotation should reflect that.
      expect(r.stdout).toMatch(/scene_create\s+\[hand-written\]/);
    });
  });

  // ---------------------------------------------------------------------
  // describe + examples discovery commands
  // ---------------------------------------------------------------------

  describe('discovery commands', () => {
    beforeEach(() => {
      mockListTools.mockReturnValue([
        {
          name: 'scene_create',
          description: 'Create a scene\n\nMore detail.',
          inputSchema: {
            type: 'object',
            properties: { name: { type: 'string', description: 'Scene name' } },
            required: ['name'],
          },
          cli: {
            command: 'scene create',
            examples: ['sas scene create "Verse"', 'sas run scene_create -p name=Verse'],
          },
        },
      ]);
    });

    it('describe prints schema + examples', async () => {
      const r = await runCli([...portArgs, 'describe', 'scene_create'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('NAME');
      expect(r.stdout).toContain('scene_create');
      expect(r.stdout).toContain('SURFACE');
      expect(r.stdout).toContain('EXAMPLES');
      expect(r.stdout).toContain('sas scene create "Verse"');
    });

    it('examples prints just the example lines', async () => {
      const r = await runCli([...portArgs, 'examples', 'scene_create'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim().split('\n')).toEqual([
        'sas scene create "Verse"',
        'sas run scene_create -p name=Verse',
      ]);
    });

    it('describe --json prints the structured action object', async () => {
      const r = await runCli([...portArgs, '--json', 'describe', 'scene_create'], {
        homeDir: tmpHome,
      });
      expect(r.exitCode).toBe(0);
      const parsed = JSON.parse(r.stdout);
      expect(parsed.name).toBe('scene_create');
      expect(parsed.cli.examples).toHaveLength(2);
    });
  });
});
