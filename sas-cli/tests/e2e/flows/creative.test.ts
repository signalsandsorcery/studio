/**
 * E2E: Phase 5C creative-composite shortcuts.
 *
 *   sas make beat --vibe ... [--plan-only] [--bars N] [--key ...] ...
 *   sas revise track <id> --direction ... [--lock ...] [--plan-only]
 *   sas revise scene --direction ... [--scope all|harmony|rhythm] [--plan-only]
 *   sas summarize project [--verbosity concise|detailed]
 *
 * Asserts the CLI flag-parsing layer maps to the right ToolRegistry action
 * + params, and that the human-mode renderer surfaces enough information
 * for the user (plan id, applied steps, checkpoint, summary text).
 */

import { runSas, runSasJson, ensureCliBuilt } from '../helpers/sas';
import { startTestServer, type TestServerHandle } from '../helpers/test-server';

let server: TestServerHandle;

beforeAll(() => {
  ensureCliBuilt();
});

beforeEach(async () => {
  server = await startTestServer();
});

afterEach(async () => {
  await server.stop();
});

interface CompositeEnvelope {
  success: boolean;
  data?: {
    success: boolean;
    message?: string;
    changes?: {
      mode?: 'plan_only' | 'applied';
      plan?: { id: string; type: string; steps?: Array<{ label?: string }> };
      checkpoint?: string;
      appliedSteps?: number;
      totalSteps?: number;
      revisedRoles?: string[];
    };
  };
}

interface SummarizeEnvelope {
  success: boolean;
  data?: {
    success: boolean;
    changes?: {
      summary: string;
      verbosity: 'concise' | 'detailed';
      counts: { scenes: number; tracks: number; checkpoints: number };
    };
  };
}

// ---------------------------------------------------------------------------
// sas make beat
// ---------------------------------------------------------------------------

describe('sas make beat (e2e)', () => {
  it('forwards every flag to make_beat', async () => {
    await runSas(
      [
        'make', 'beat',
        '--vibe', 'chill lo-fi',
        '--scene-name', 'Verse',
        '--bars', '8',
        '--bpm', '85',
        '--key', 'A minor',
        '--roles', 'kicks,bass,keys',
      ],
      { port: server.port },
    );
    const last = server.lastExecute();
    expect(last?.action).toBe('make_beat');
    expect(last?.params).toEqual(
      expect.objectContaining({
        vibe: 'chill lo-fi',
        sceneName: 'Verse',
        bars: 8,
        bpm: 85,
        key: 'A minor',
        roles: ['kicks', 'bass', 'keys'],
      }),
    );
  });

  it('--plan-only sets planOnly=true and prints the plan but skips apply', async () => {
    const res = await runSas(
      ['make', 'beat', '--vibe', 'techno', '--plan-only'],
      { port: server.port },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('Plan:');
    expect(res.stdout).toContain('Type: scene_create');
    expect(res.stdout).toContain('planOnly=true');
    expect(server.lastExecute()?.params?.planOnly).toBe(true);
  });

  it('default (no --plan-only) reports applied steps + checkpoint', async () => {
    const res = await runSas(
      ['make', 'beat', '--vibe', 'house', '--checkpoint', 'pre-house'],
      { port: server.port },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toMatch(/Applied 1\/1/);
    expect(res.stdout).toContain('Checkpoint: pre-house');
    expect(server.lastExecute()?.params?.checkpointName).toBe('pre-house');
  });

  it('--json emits the doubly-wrapped envelope', async () => {
    const { envelope } = await runSasJson<CompositeEnvelope>(
      ['make', 'beat', '--vibe', 'jazz', '--plan-only'],
      { port: server.port },
    );
    expect(envelope.success).toBe(true);
    expect(envelope.data?.changes?.mode).toBe('plan_only');
    expect(envelope.data?.changes?.plan?.type).toBe('scene_create');
  });
});

// ---------------------------------------------------------------------------
// sas revise track
// ---------------------------------------------------------------------------

describe('sas revise track (e2e)', () => {
  it('exits 2 when --direction is missing', async () => {
    const res = await runSas(['revise', 'track', 't-123'], { port: server.port });
    expect(res.exitCode).toBe(2);
    expect(res.stderr.toLowerCase()).toContain('--direction');
  });

  it('forwards trackId + direction + parsed lock list', async () => {
    await runSas(
      [
        'revise', 'track', 't-bass',
        '--direction', 'darker',
        '--lock', 'rhythm,key',
        '--bars', '8',
      ],
      { port: server.port },
    );
    const last = server.lastExecute();
    expect(last?.action).toBe('revise_track');
    expect(last?.params).toEqual(
      expect.objectContaining({
        trackId: 't-bass',
        direction: 'darker',
        lock: ['rhythm', 'key'],
        bars: 8,
      }),
    );
  });

  it('--plan-only emits plan envelope', async () => {
    const { envelope } = await runSasJson<CompositeEnvelope>(
      ['revise', 'track', 't1', '--direction', 'jazzier', '--plan-only'],
      { port: server.port },
    );
    expect(envelope.data?.changes?.mode).toBe('plan_only');
    expect(envelope.data?.changes?.plan?.type).toBe('track_revise');
  });
});

// ---------------------------------------------------------------------------
// sas revise scene
// ---------------------------------------------------------------------------

describe('sas revise scene (e2e)', () => {
  it('forwards direction + scope + sceneId', async () => {
    await runSas(
      [
        'revise', 'scene',
        '--scene-id', 'verse-1',
        '--direction', 'darker',
        '--scope', 'harmony',
      ],
      { port: server.port },
    );
    const last = server.lastExecute();
    expect(last?.action).toBe('revise_scene');
    expect(last?.params).toEqual(
      expect.objectContaining({
        sceneId: 'verse-1',
        direction: 'darker',
        scope: 'harmony',
      }),
    );
  });

  it('exits 2 when direction is omitted', async () => {
    const res = await runSas(['revise', 'scene', '--scope', 'all'], { port: server.port });
    expect(res.exitCode).toBe(2);
    expect(res.stderr.toLowerCase()).toContain('--direction');
  });

  it('reports revisedRoles in the apply envelope', async () => {
    const res = await runSas(
      ['revise', 'scene', '--direction', 'sparser'],
      { port: server.port },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('Revised roles: bass, pads');
  });
});

// ---------------------------------------------------------------------------
// sas summarize project
// ---------------------------------------------------------------------------

describe('sas summarize project (e2e)', () => {
  it('prints the summary message in human mode', async () => {
    const res = await runSas(['summarize', 'project'], { port: server.port });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('E2E Test Project');
    expect(server.lastExecute()?.action).toBe('summarize_project');
  });

  it('forwards --verbosity to summarize_project', async () => {
    await runSas(
      ['summarize', 'project', '--verbosity', 'detailed'],
      { port: server.port },
    );
    expect(server.lastExecute()?.params?.verbosity).toBe('detailed');
  });

  it('--json emits the structured envelope', async () => {
    const { envelope } = await runSasJson<SummarizeEnvelope>(
      ['summarize', 'project'],
      { port: server.port },
    );
    expect(envelope.success).toBe(true);
    expect(envelope.data?.changes?.verbosity).toBe('concise');
    expect(envelope.data?.changes?.counts).toEqual({ scenes: 0, tracks: 0, checkpoints: 0 });
  });
});
