/**
 * The installed `sas` (cli/) against the app's own API server: a child process, a real port, and the registry of the
 * tools played by this test. How each command ends, what it prints, and what it asks the app.
 */

import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ApiDoor } from '../../main/services/api-door';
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
const APP = path.resolve(__dirname, '../../..');

const TOOLS = [
  {
    name: 'scene_create',
    description: 'Create a scene',
    inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'Scene name' } }, required: ['name'] },
    cli: { command: 'scene create', examples: ['sas scene create "Verse"', 'sas run scene_create -p name=Verse'] },
  },
  { name: 'dsl_generate_midi', description: 'Write notes', inputSchema: { type: 'object', properties: { track: { type: 'string' } } } },
];

const NO_PROJECT = {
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
      { id: 'project_bound', status: 'satisfied', description: 'A bound project', observed: 'My Set', cli: 'sas run create_project -p name="My Set"', mcp: { tool: 'create_project', args: { name: 'My Set' } } },
      { id: 'scene_active', status: 'missing', description: 'An active scene', observed: 'none', cli: 'sas scene create "Verse"', mcp: { tool: 'scene_create', args: { name: 'Verse' } } },
    ],
  },
};

// --- Helpers -------------------------------------------------------------

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the program as built for this test, with a home of its own. */
function runCli(
  args: string[],
  opts: { homeDir?: string; timeoutMs?: number } = {}
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(built, 'cli/sas.js'), ...args], {
      env: {
        ...process.env,
        HOME: opts.homeDir || process.env.HOME,
        // Windows os.homedir() reads USERPROFILE, not HOME — set both so the
        // temp-home redirection holds on every platform.
        USERPROFILE: opts.homeDir || process.env.USERPROFILE,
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

const portArgs = ['--api', `http://127.0.0.1:${TEST_PORT}`];

// --- Suite ---------------------------------------------------------------

let built = '';

describe('the installed sas, end to end', () => {
  let server: SASApiServer;
  let tmpHome: string;

  beforeAll(async () => {
    built = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-built-'));
    const tsc = spawnSync(process.execPath, [path.join(APP, 'node_modules/typescript/bin/tsc'), '-p', path.join(APP, 'tsconfig.cli.json'), '--outDir', path.join(built, 'cli')], { encoding: 'utf8' });
    expect(tsc.stdout).toBe('');
    process.env.SAS_API_PORT = String(TEST_PORT);
    server = new SASApiServer();
    // The app asks every caller for this boot's token; the tool finds it where a musician's shell would, or is given it.
    process.env.SAS_API_TOKEN = ApiDoor.getInstance().ensureCliToken().token;
    server.start();
    // Give the server a beat to bind.
    await new Promise((done) => { setTimeout(done, 200); });
  }, 60_000);

  afterAll(() => {
    if (server) server.stop();
    fs.rmSync(built, { recursive: true, force: true });
    delete process.env.SAS_API_PORT;
    delete process.env.SAS_API_TOKEN;
  });

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cli-int-'));
    mockListTools.mockReset().mockReturnValue(TOOLS);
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

    it('returns 1 when the tool itself failed', async () => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue({
        success: false,
        action: 'scene_create',
        message: 'oops',
        error: 'something broke',
      });
      const r = await runCli([...portArgs, 'run', 'scene_create'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(1);
    });

    it('returns 1 when nothing listens there, and says so', async () => {
      const r = await runCli(['--api', 'http://127.0.0.1:1', 'run', 'scene_create'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(1);
      expect(r.stderr).toContain('Cannot reach S&S API at http://127.0.0.1:1');
    });
  });

  // ---------------------------------------------------------------------
  // What a tool answers comes through whole
  // ---------------------------------------------------------------------

  describe('the next steps of a success, and the way out of a refusal', () => {
    it('comes through as the tool gave it', async () => {
      mockHas.mockReturnValue(true);
      const nextSteps = [{
        description: 'Compose tracks for this scene',
        cli: `sas run compose_scene --json '{"sceneId":"abc-1"}'`,
        mcp: { tool: 'compose_scene', args: { sceneId: 'abc-1' } },
        priority: 'primary',
      }];
      mockExecute.mockResolvedValue({ success: true, action: 'scene_create', message: 'Created scene: Verse (4 bars)', nextSteps });
      const r = await runCli([...portArgs, 'run', 'scene_create', '-p', 'name=Verse'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.stdout).nextSteps).toEqual(nextSteps);
      expect(mockExecute.mock.calls[0].slice(0, 2)).toEqual(['scene_create', { name: 'Verse' }]);
    });

    it('a refusal keeps its reason, its way out and the chain of what is missing', async () => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue(NO_PROJECT);
      const r = await runCli([...portArgs, 'run', 'dsl_generate_midi', '-p', 'track=Bass'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(1);
      expect(JSON.parse(r.stdout).remediation).toEqual(NO_PROJECT.remediation);
    });
  });

  // ---------------------------------------------------------------------
  // --human: the same answers, for a person
  // ---------------------------------------------------------------------

  describe('--human', () => {
    it('a success: its message, what it carries, and what can come next', async () => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue({
        success: true,
        action: 'list_scenes',
        message: '2 scenes',
        // A name can hold what a terminal takes for a command.
        changes: { active: 's1', scenes: [{ id: 's1', name: 'Verse\u001b[31m', bars: 4 }, { id: 's2', name: 'Refrain', bars: 16 }], tags: [], key: { root: 'C', mode: null } },
        nextSteps: [{ description: 'Play it', cli: 'sas run play_scene -p sceneId=s1' }],
      });
      const r = await runCli([...portArgs, '--human', 'scene_create', 'Verse'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(0);
      expect(r.stdout.split('\n')).toEqual([
        '2 scenes',
        'active: s1',
        'scenes:',
        '  id  name        bars',
        '  s1  Verse [31m  4',
        '  s2  Refrain     16',
        'tags: none',
        'key:',
        '  root: C',
        '  mode: —',
        '',
        'Next:',
        '  Play it',
        '    sas run play_scene -p sceneId=s1',
        '',
      ]);
    });

    it('a refusal: why, what to do, and what is missing, on stderr', async () => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue(NO_PROJECT);
      const r = await runCli([...portArgs, 'run', 'dsl_generate_midi', '--human'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr.split('\n')).toEqual([
        'Refused: Cannot dsl generate midi: no project is currently bound',
        'Code: No project bound',
        'Reason: No project is bound to the assistant.',
        'What to do: Create or open a project first.',
        '  sas run create_project -p name="My Set"',
        'It needs, in this order:',
        '  1. A bound project: there (My Set)',
        '  2. An active scene: missing (none)',
        '     sas scene create "Verse"',
        '',
      ]);
    });

    it('a question back: every choice with its command', async () => {
      mockHas.mockReturnValue(true);
      mockExecute.mockResolvedValue({
        success: false, action: 'play_scene', message: 'Which Verse?', error: 'clarification_needed',
        clarification: { question: 'Which Verse?', options: [{ label: 'Verse', detail: '4 bars', cli: 'sas run play_scene -p sceneId=s1' }, { label: 'Verse', cli: 'sas run play_scene -p sceneId=s2' }] },
      });
      const r = await runCli([...portArgs, '--human', 'scene_create', 'Verse'], { homeDir: tmpHome });
      expect(r.stderr).toContain('Which one:\n  1. Verse (4 bars)\n     sas run play_scene -p sceneId=s1\n  2. Verse\n     sas run play_scene -p sceneId=s2\n');
    });
  });

  // ---------------------------------------------------------------------
  // sas plan "<words>"
  // ---------------------------------------------------------------------

  describe('plan', () => {
    it('names the tool and what it needs first, runs nothing, and ends with 1 while something is missing', async () => {
      const r = await runCli([...portArgs, 'plan', 'generate', 'a', 'bassline'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(1);
      const plan = JSON.parse(r.stdout);
      expect(plan).toMatchObject({ goal: 'generate a bassline', tool: 'dsl_generate_midi', role: 'bass' });
      expect(plan.prerequisiteChain[0]).toMatchObject({ id: 'project_bound', status: 'missing', mcp: { tool: expect.any(String) } });
      const read = await runCli([...portArgs, 'plan', 'generate a bassline', '--human'], { homeDir: tmpHome });
      expect(read.stdout).toMatch(/^"generate a bassline" is done by dsl_generate_midi\. It needs, in this order:\n {2}1\. A bound project: missing/);
      expect(mockExecute).not.toHaveBeenCalled();
    });

    it('ends with 0 when all of it is there', async () => {
      mockGetCurrentProject.mockReturnValue({ id: 'p1', name: 'My Set', activeSceneId: 'scene-1' });
      mockGetSceneList.mockResolvedValue({ ok: true, data: [{ id: 'scene-1', name: 'Verse', muted: false, solo: false, trackIds: [] }] });
      mockGetTrackList.mockResolvedValue({ ok: true, data: [{ id: 't1', name: 'Bass', index: 0, muted: false, solo: false, volume: 0.5, pan: 0 }] });
      const r = await runCli([...portArgs, 'plan', 'play the scene', '--human'], { homeDir: tmpHome });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toContain('1. A bound project: there');
      expect(r.stdout).not.toContain('missing');
    });

    it('says so when the words lead to no tool, and a flag that is not one is no goal', async () => {
      const r = await runCli([...portArgs, 'plan', 'wash the car', '--human'], { homeDir: tmpHome });
      expect(r.stdout).toContain('No tool goes by "wash the car".');
      const wrong = await runCli([...portArgs, 'plan', 'creat', '--intent', 'a beat'], { homeDir: tmpHome });
      expect(wrong.exitCode).toBe(1);
      expect(wrong.stderr).toContain('unknown action: plan');
    });
  });

  // ---------------------------------------------------------------------
  // What there is, and how it is used
  // ---------------------------------------------------------------------

  it('help <action>: its parameters, its words and its examples', async () => {
    const r = await runCli([...portArgs, 'help', 'scene_create'], { homeDir: tmpHome });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('--name <string> (required) — Scene name');
    expect(r.stdout).toContain('BY ITS WORDS\n  sas scene create\n');
    expect(r.stdout).toContain('EXAMPLES\n  sas scene create "Verse"\n  sas run scene_create -p name=Verse\n');
  });

  it('a tool goes by its words, and what stands without a flag is what it needs', async () => {
    mockHas.mockReturnValue(true);
    mockExecute.mockResolvedValue({ success: true, action: 'scene_create' });
    expect((await runCli([...portArgs, 'scene', 'create', 'Verse'], { homeDir: tmpHome })).exitCode).toBe(0);
    expect(mockExecute.mock.calls[0].slice(0, 2)).toEqual(['scene_create', { name: 'Verse' }]);
  });
});
