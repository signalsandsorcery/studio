/**
 * Tests for audio-analysis-tools — agent-facing audio feature extraction.
 *
 * Strategy: mock both `requireConsent` (so no Electron dialog) and
 * `extractAudioFeatures` (so we don't need a real sas-audio-tool binary
 * or audio fixture). Use real filesystem stat against a per-test temp
 * directory so the path-resolution + non-existent-file paths are
 * exercised end-to-end.
 */

import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';

const mockRequireConsent = jest.fn();
const mockExtractAudioFeatures = jest.fn();
const mockDetectKey = jest.fn();
const mockMeasureLoudness = jest.fn();

jest.mock('../../services/agent-consent', () => ({
  requireConsent: (...args: unknown[]) => mockRequireConsent(...args),
}));
jest.mock('../../services/audio-feature-service', () => ({
  extractAudioFeatures: (...args: unknown[]) => mockExtractAudioFeatures(...args),
  detectKey: (...args: unknown[]) => mockDetectKey(...args),
  measureLoudness: (...args: unknown[]) => mockMeasureLoudness(...args),
}));

import { sas_analyze_audio } from '../audio-analysis-tools';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../job-tools';

/**
 * Drive sas_analyze_audio's async-job to terminal state. The handler now
 * returns a jobId envelope immediately; the actual analysis happens in the
 * background. Tests that need the workflow's natural OperationResult call
 * this helper to wait for completion and unwrap the inner result.
 *
 * If the handler short-circuits with no jobId (validation failure or
 * consent denial), the helper returns the immediate envelope as `queued`
 * with `workflowResult: null` so caller assertions still apply.
 */
async function driveAnalyze(args: Record<string, unknown>): Promise<{
  queued: Awaited<ReturnType<typeof sas_analyze_audio.handler>>;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await sas_analyze_audio.handler(args);
  const jobId = (queued.changes as Record<string, unknown> | undefined)?.jobId as string | undefined;
  if (!jobId) {
    return { queued, workflowResult: null, jobError: undefined, jobStatus: undefined };
  }
  let stillWaiting = true;
  let waited;
  const deadline = Date.now() + 5000;
  while (stillWaiting && Date.now() < deadline) {
    waited = await wait_for_job.handler({ jobId, timeoutSeconds: 1 });
    stillWaiting = (waited.changes as Record<string, unknown> | undefined)?.stillWaiting === true;
  }
  if (!waited) throw new Error(`driveAnalyze: jobId=${jobId} timed out`);
  const changes = waited.changes as Record<string, unknown>;
  const inner = changes.result as Record<string, unknown> | undefined;
  return {
    queued,
    workflowResult: inner ?? null,
    jobError: changes.error as string | undefined,
    jobStatus: changes.status as string | undefined,
  };
}

function resetJobMgr(): void {
  const mgr = JobManager.getInstance();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).jobs.clear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (mgr as any).pendingWorkflows.clear();
}

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-audio-analysis-test-'));
  mockRequireConsent.mockReset();
  mockExtractAudioFeatures.mockReset();
  mockDetectKey.mockReset();
  mockMeasureLoudness.mockReset();
  resetJobMgr();
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function approve(): void {
  mockRequireConsent.mockResolvedValue({ approved: true });
}
function deny(): void {
  mockRequireConsent.mockResolvedValue({ approved: false });
}

describe('sas_analyze_audio', () => {
  it('returns features on a successful analysis', async () => {
    approve();
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 128.0, durationSeconds: 4.5, sampleRate: 44100, channels: 2 },
    });
    const target = path.join(tmpDir, 'preview.wav');
    await fs.writeFile(target, Buffer.alloc(64));

    const { workflowResult } = await driveAnalyze({ path: target });

    expect(workflowResult?.success).toBe(true);
    const inner = workflowResult?.changes as Record<string, unknown>;
    const features = inner.features as { bpm: number; durationSeconds: number; sampleRate: number; channels: number };
    expect(features.bpm).toBe(128.0);
    expect(features.durationSeconds).toBe(4.5);
    expect(features.sampleRate).toBe(44100);
    expect(features.channels).toBe(2);
    expect(mockExtractAudioFeatures).toHaveBeenCalledWith(target);
    expect(workflowResult?.message).toMatch(/128.*BPM/);
  });

  it('strips file:// prefix when the agent passes through a sas_render_preview URL unchanged', async () => {
    approve();
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 100, durationSeconds: 2, sampleRate: 48000, channels: 2 },
    });
    const target = path.join(tmpDir, 'preview.wav');
    await fs.writeFile(target, Buffer.alloc(8));

    const { workflowResult } = await driveAnalyze({ path: `file://${target}` });

    expect(workflowResult?.success).toBe(true);
    expect(mockExtractAudioFeatures).toHaveBeenCalledWith(target);
  });

  it('expands ~ in the path before stat + consent', async () => {
    approve();
    mockExtractAudioFeatures.mockResolvedValue({
      success: false,
      error: 'unused — we just want to see the resolved path',
    });

    await sas_analyze_audio.handler({ path: '~/nonexistent.wav' });

    // Tilde-expansion should have happened before stat. Stat fails (file doesn't
    // exist), so consent is never prompted, but extractAudioFeatures must not
    // have been called either (we short-circuit on stat failure).
    expect(mockExtractAudioFeatures).not.toHaveBeenCalled();
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('returns consent_denied without invoking the analyzer when user cancels', async () => {
    deny();
    const target = path.join(tmpDir, 'preview.wav');
    await fs.writeFile(target, Buffer.alloc(8));

    const result = await sas_analyze_audio.handler({ path: target });

    expect(result.success).toBe(false);
    expect(result.error).toBe('consent_denied');
    expect(mockExtractAudioFeatures).not.toHaveBeenCalled();
  });

  it('rejects when the target is a directory', async () => {
    const result = await sas_analyze_audio.handler({ path: tmpDir });

    expect(result.success).toBe(false);
    expect(result.error).toBe('not_a_file');
    expect(mockRequireConsent).not.toHaveBeenCalled();
    expect(mockExtractAudioFeatures).not.toHaveBeenCalled();
  });

  it('async job FAILS when the only requested analysis fails', async () => {
    approve();
    mockExtractAudioFeatures.mockResolvedValue({
      success: false,
      error: 'Audio processor binary not found.',
    });
    const target = path.join(tmpDir, 'preview.wav');
    await fs.writeFile(target, Buffer.alloc(8));

    const { jobStatus, jobError } = await driveAnalyze({ path: target });

    expect(jobStatus).toBe('failed');
    expect(jobError).toContain('no analyses succeeded');
  });

  it('rejects missing path with a structured envelope (no consent prompt)', async () => {
    const result = await sas_analyze_audio.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('missing_path');
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('reports a stat failure when the file does not exist', async () => {
    const result = await sas_analyze_audio.handler({ path: path.join(tmpDir, 'missing.wav') });
    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
    expect(mockRequireConsent).not.toHaveBeenCalled();
    expect(mockExtractAudioFeatures).not.toHaveBeenCalled();
  });

  it('runs only BPM by default and does NOT call key/loudness analyzers', async () => {
    approve();
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 120, durationSeconds: 4, sampleRate: 44100, channels: 2 },
    });
    const target = path.join(tmpDir, 'preview.wav');
    await fs.writeFile(target, Buffer.alloc(8));

    const { workflowResult } = await driveAnalyze({ path: target });

    expect(workflowResult?.success).toBe(true);
    expect(mockExtractAudioFeatures).toHaveBeenCalledTimes(1);
    expect(mockDetectKey).not.toHaveBeenCalled();
    expect(mockMeasureLoudness).not.toHaveBeenCalled();
    const inner = workflowResult?.changes as Record<string, unknown>;
    expect(inner.analysesRun).toEqual(['bpm']);
  });

  it('runs all three analyses in parallel when requested and merges into features', async () => {
    approve();
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 128, durationSeconds: 4.5, sampleRate: 44100, channels: 2 },
    });
    mockDetectKey.mockResolvedValue({
      success: true,
      estimate: { key: 'F', mode: 'minor', keyLabel: 'F minor', confidence: 0.83 },
    });
    mockMeasureLoudness.mockResolvedValue({
      success: true,
      measurement: { lufs: -14.5, peakDb: -1.2, peakLinear: 0.872 },
    });
    const target = path.join(tmpDir, 'preview.wav');
    await fs.writeFile(target, Buffer.alloc(8));

    const { workflowResult } = await driveAnalyze({
      path: target,
      analyses: ['bpm', 'key', 'loudness'],
    });

    expect(workflowResult?.success).toBe(true);
    const c = workflowResult?.changes as { features: Record<string, unknown>; analysesRun: string[] };
    expect(c.features).toMatchObject({
      bpm: 128,
      durationSeconds: 4.5,
      key: 'F',
      mode: 'minor',
      keyLabel: 'F minor',
      keyConfidence: 0.83,
      lufs: -14.5,
      peakDb: -1.2,
    });
    expect([...c.analysesRun].sort()).toEqual(['bpm', 'key', 'loudness']);
    // All analyzers should have been invoked.
    expect(mockExtractAudioFeatures).toHaveBeenCalled();
    expect(mockDetectKey).toHaveBeenCalled();
    expect(mockMeasureLoudness).toHaveBeenCalled();
    // Message should include each surface's summary.
    expect(workflowResult?.message).toMatch(/BPM/);
    expect(workflowResult?.message).toMatch(/F minor/);
    expect(workflowResult?.message).toMatch(/LUFS/);
  });

  it('silent input reads silent (-inf, null in JSON), never 0 LUFS (S-389 follow-up)', async () => {
    approve();
    mockMeasureLoudness.mockResolvedValue({
      success: true,
      measurement: { lufs: Number.NEGATIVE_INFINITY, peakDb: Number.NEGATIVE_INFINITY, peakLinear: 0 },
    });
    const target = path.join(tmpDir, 'silent.wav');
    await fs.writeFile(target, Buffer.alloc(8));
    const { workflowResult } = await driveAnalyze({ path: target, analyses: ['loudness'] });
    expect(workflowResult?.success).toBe(true);
    const c = JSON.parse(JSON.stringify(workflowResult?.changes)) as { features: Record<string, unknown> };
    expect(c.features).toMatchObject({ silent: true, lufs: null, peakDb: null, peakLinear: 0 });
    expect(workflowResult?.message).toContain('-∞ LUFS');
  });

  it('partial-recovers: BPM succeeds, key fails — overall success=true with analysesFailed', async () => {
    approve();
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 100, durationSeconds: 2, sampleRate: 48000, channels: 2 },
    });
    mockDetectKey.mockResolvedValue({ success: false, error: 'detect-key failed' });
    const target = path.join(tmpDir, 'preview.wav');
    await fs.writeFile(target, Buffer.alloc(8));

    const { workflowResult } = await driveAnalyze({
      path: target,
      analyses: ['bpm', 'key'],
    });

    expect(workflowResult?.success).toBe(true);
    const c = workflowResult?.changes as { analysesRun: string[]; analysesFailed: Array<{ mode: string; reason: string }> };
    expect(c.analysesRun).toEqual(['bpm']);
    expect(c.analysesFailed).toHaveLength(1);
    expect(c.analysesFailed[0]).toEqual({ mode: 'key', reason: 'detect-key failed' });
  });

  it('async job FAILS when ALL requested analyses fail', async () => {
    approve();
    mockExtractAudioFeatures.mockResolvedValue({ success: false, error: 'binary missing' });
    mockDetectKey.mockResolvedValue({ success: false, error: 'binary missing' });
    const target = path.join(tmpDir, 'preview.wav');
    await fs.writeFile(target, Buffer.alloc(8));

    const { jobStatus, jobError } = await driveAnalyze({
      path: target,
      analyses: ['bpm', 'key'],
    });

    expect(jobStatus).toBe('failed');
    expect(jobError).toContain('no analyses succeeded');
  });

  it('rejects invalid analysis mode names', async () => {
    const result = await sas_analyze_audio.handler({
      path: '/tmp/x.wav',
      analyses: ['bpm', 'mood'],
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_analyses');
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('rejects non-array analyses with a structured envelope', async () => {
    const result = await sas_analyze_audio.handler({ path: '/tmp/x.wav', analyses: 'bpm' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_analyses');
    expect(mockRequireConsent).not.toHaveBeenCalled();
  });

  it('deduplicates repeated modes in the analyses array', async () => {
    approve();
    mockExtractAudioFeatures.mockResolvedValue({
      success: true,
      features: { bpm: 100, durationSeconds: 2, sampleRate: 48000, channels: 2 },
    });
    const target = path.join(tmpDir, 'preview.wav');
    await fs.writeFile(target, Buffer.alloc(8));

    const { workflowResult } = await driveAnalyze({
      path: target,
      analyses: ['bpm', 'bpm', 'bpm'],
    });

    expect(mockExtractAudioFeatures).toHaveBeenCalledTimes(1);
    const inner = workflowResult?.changes as Record<string, unknown>;
    expect(inner.analysesRun).toEqual(['bpm']);
  });
});
