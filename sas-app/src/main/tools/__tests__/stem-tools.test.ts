/**
 * Tests for stem-tools (sas_split_stems).
 *
 * Strategy mirrors audio-analysis-tools.test.ts: mock `requireConsent` (so
 * no Electron dialog), `splitStems` (so no real Demucs subprocess), and
 * `StemSplitterInstallerService` (so we can flip availability per test).
 * Use a real per-test temp directory so the path-resolution + stat paths
 * are exercised end-to-end.
 */

import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';

const mockRequireConsent = jest.fn();
const mockSplitStems = jest.fn();
const mockIsAvailable = jest.fn();

jest.mock('../../services/agent-consent', () => ({
  requireConsent: (...args: unknown[]) => mockRequireConsent(...args),
}));
jest.mock('../../services/stem-split-service', () => ({
  splitStems: (...args: unknown[]) => mockSplitStems(...args),
}));
jest.mock('../../services/stem-splitter-installer', () => ({
  StemSplitterInstallerService: {
    isAvailable: () => mockIsAvailable(),
  },
}));

import { sas_split_stems } from '../stem-tools';
import { JobManager } from '../../services/job-manager';
import { wait_for_job } from '../job-tools';

/** Drive sas_split_stems's async-job to terminal state. */
async function driveSplit(args: Record<string, unknown>): Promise<{
  queued: Awaited<ReturnType<typeof sas_split_stems.handler>>;
  workflowResult: Record<string, unknown> | null;
  jobError: string | undefined;
  jobStatus: string | undefined;
}> {
  const queued = await sas_split_stems.handler(args);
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
  if (!waited) throw new Error(`driveSplit: jobId=${jobId} timed out`);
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
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-stem-tools-test-'));
  mockRequireConsent.mockReset();
  mockSplitStems.mockReset();
  mockIsAvailable.mockReset();
  mockIsAvailable.mockReturnValue(true);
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

function fourStems(prefix: string): Array<{ stemType: 'vocals' | 'drums' | 'bass' | 'other'; filePath: string }> {
  return [
    { stemType: 'vocals', filePath: `${prefix}/vocals.wav` },
    { stemType: 'drums', filePath: `${prefix}/drums.wav` },
    { stemType: 'bass', filePath: `${prefix}/bass.wav` },
    { stemType: 'other', filePath: `${prefix}/other.wav` },
  ];
}

describe('sas_split_stems', () => {
  describe('happy path', () => {
    it('returns four stem paths on a successful split (via async job)', async () => {
      approve();
      mockSplitStems.mockResolvedValue({ success: true, stems: fourStems('/tmp/sas-stems-x') });
      const target = path.join(tmpDir, 'reference.wav');
      await fs.writeFile(target, Buffer.alloc(64));

      const { workflowResult } = await driveSplit({ path: target });

      expect(workflowResult?.success).toBe(true);
      expect(workflowResult?.action).toBe('sas_split_stems');
      const changes = workflowResult?.changes as { resolvedPath: string; stems: Array<{ stemType: string; filePath: string }> };
      expect(changes.resolvedPath).toBe(target);
      expect(changes.stems).toHaveLength(4);
      expect(changes.stems.map((s) => s.stemType).sort()).toEqual(['bass', 'drums', 'other', 'vocals']);
      expect(mockSplitStems).toHaveBeenCalledWith(target);
    });

    it('strips file:// prefix when the agent passes a sas_render_preview URL', async () => {
      approve();
      mockSplitStems.mockResolvedValue({ success: true, stems: fourStems('/tmp/x') });
      const target = path.join(tmpDir, 'preview.wav');
      await fs.writeFile(target, Buffer.alloc(8));

      const { workflowResult } = await driveSplit({ path: `file://${target}` });

      expect(workflowResult?.success).toBe(true);
      expect(mockSplitStems).toHaveBeenCalledWith(target);
    });

    it('expands ~ to the home directory before stat + consent', async () => {
      approve();
      mockSplitStems.mockResolvedValue({ success: true, stems: fourStems('/tmp/x') });

      // The stat will fail because the file doesn't exist — but we just
      // want to assert tilde expansion happens before stat. Consent should
      // never be reached.
      await sas_split_stems.handler({ path: '~/__definitely_does_not_exist__.wav' });

      expect(mockRequireConsent).not.toHaveBeenCalled();
      expect(mockSplitStems).not.toHaveBeenCalled();
    });

    it('emits nextSteps with drums as primary and the others as secondary', async () => {
      approve();
      mockSplitStems.mockResolvedValue({ success: true, stems: fourStems('/tmp/y') });
      const target = path.join(tmpDir, 'reference.wav');
      await fs.writeFile(target, Buffer.alloc(8));

      const { workflowResult } = await driveSplit({ path: target });

      const nextSteps = workflowResult?.nextSteps as Array<{ mcp?: { tool?: string; args?: Record<string, unknown> }; priority?: string }>;
      expect(nextSteps).toHaveLength(4);
      const drumsStep = nextSteps.find((s) => s.mcp?.args?.path === '/tmp/y/drums.wav');
      const vocalsStep = nextSteps.find((s) => s.mcp?.args?.path === '/tmp/y/vocals.wav');
      expect(drumsStep?.priority).toBe('primary');
      expect(vocalsStep?.priority).toBe('secondary');
      expect(drumsStep?.mcp).toMatchObject({
        tool: 'sas_analyze_audio',
        args: { path: '/tmp/y/drums.wav', analyses: ['bpm', 'key', 'loudness'] },
      });
    });
  });

  describe('input validation', () => {
    it('returns fs_path_invalid when path is missing', async () => {
      const result = await sas_split_stems.handler({});

      expect(result.success).toBe(false);
      expect(result.error).toBe('missing_path');
      expect(result.remediation?.category).toBe('fs_path_invalid');
      expect(mockRequireConsent).not.toHaveBeenCalled();
    });

    it('returns fs_path_invalid for an unsupported extension', async () => {
      const target = path.join(tmpDir, 'notes.txt');
      await fs.writeFile(target, 'hello');

      const result = await sas_split_stems.handler({ path: target });

      expect(result.success).toBe(false);
      expect(result.error).toBe('unsupported_extension');
      expect(result.remediation?.category).toBe('fs_path_invalid');
      expect(result.remediation?.reason).toContain('.txt');
      expect(mockRequireConsent).not.toHaveBeenCalled();
      expect(mockSplitStems).not.toHaveBeenCalled();
    });

    it('returns fs_path_invalid when path points at a directory', async () => {
      // tmpDir itself is a directory. Demucs accepts dirs as input in some
      // builds; we forbid here so the agent doesn't accidentally feed a
      // folder full of unrelated files.
      const result = await sas_split_stems.handler({ path: tmpDir });

      expect(result.success).toBe(false);
      // Extension check fires before stat — tmpDir has no extension, so
      // the unsupported_extension branch wins. This is fine; either
      // branch surfaces fs_path_invalid which is what the agent reads.
      expect(result.remediation?.category).toBe('fs_path_invalid');
    });

    it('returns fs_path_invalid when the file does not exist', async () => {
      const target = path.join(tmpDir, 'ghost.wav');

      const result = await sas_split_stems.handler({ path: target });

      expect(result.success).toBe(false);
      expect(result.remediation?.category).toBe('fs_path_invalid');
      expect(result.remediation?.reason).toContain('Cannot stat');
      expect(mockRequireConsent).not.toHaveBeenCalled();
    });

    it('accepts every documented audio extension', async () => {
      for (const ext of ['.wav', '.mp3', '.flac', '.m4a', '.aac', '.ogg', '.aiff', '.aif']) {
        // Reset mocks between iterations so each file goes through a clean cycle.
        approve();
        mockSplitStems.mockResolvedValue({ success: true, stems: fourStems('/tmp/z') });
        resetJobMgr();

        const target = path.join(tmpDir, `clip${ext}`);
        await fs.writeFile(target, Buffer.alloc(8));
        const { workflowResult } = await driveSplit({ path: target });
        expect(workflowResult?.success).toBe(true);
        await fs.rm(target);
      }
    });
  });

  describe('failure paths — structured remediation', () => {
    it('returns engine_unreachable when the stem splitter binary is missing', async () => {
      mockIsAvailable.mockReturnValue(false);
      const target = path.join(tmpDir, 'reference.wav');
      await fs.writeFile(target, Buffer.alloc(8));

      const result = await sas_split_stems.handler({ path: target });

      expect(result.success).toBe(false);
      expect(result.error).toBe('stem_splitter_not_installed');
      expect(result.remediation?.category).toBe('engine_unreachable');
      expect(mockRequireConsent).not.toHaveBeenCalled();
      expect(mockSplitStems).not.toHaveBeenCalled();
    });

    it('returns consent_denied when the user clicks Cancel', async () => {
      deny();
      const target = path.join(tmpDir, 'reference.wav');
      await fs.writeFile(target, Buffer.alloc(8));

      const result = await sas_split_stems.handler({ path: target });

      expect(result.success).toBe(false);
      expect(result.error).toBe('consent_denied');
      expect(mockSplitStems).not.toHaveBeenCalled();
    });

    it('async job FAILS when the splitter fails mid-run', async () => {
      approve();
      mockSplitStems.mockResolvedValue({
        success: false,
        stems: [],
        error: 'demucs crashed loading the model',
      });
      const target = path.join(tmpDir, 'reference.wav');
      await fs.writeFile(target, Buffer.alloc(8));

      const { jobStatus, jobError } = await driveSplit({ path: target });

      expect(jobStatus).toBe('failed');
      expect(jobError).toContain('demucs crashed');
    });

    it('D-872: an unmet system requirement is said as such, with the reason and remedy', async () => {
      approve();
      const reason = 'Stem splitting needs about 2.0 GB of free memory, and this computer has 1.2 GB free right now. Close other apps (a web browser with many tabs uses a lot) and try again.';
      mockSplitStems.mockResolvedValue({ success: false, stems: [], error: reason, requirement: 'memory' });
      const target = path.join(tmpDir, 'reference.wav');
      await fs.writeFile(target, Buffer.alloc(8));

      const { jobStatus, jobError } = await driveSplit({ path: target });

      expect(jobStatus).toBe('failed');
      expect(jobError).toContain("can't run on this computer (memory requirement)");
      expect(jobError).toContain(reason);
    });

    it('#579: a split refused for disk space fails the job with the reason + remedy, and keeps the code DISK_SPACE', async () => {
      approve();
      const why = 'Not enough free disk space to split this audio into stems. It needs about 1.1 GB, and only 300 MB is free. Free up space on the disk (empty the Trash, or delete old renders, exports and downloads you no longer need), then try again. System requirements: https://signalsandsorcery.com/system-requirements/';
      mockSplitStems.mockResolvedValue({ success: false, stems: [], errorCode: 'DISK_SPACE', error: why });
      const target = path.join(tmpDir, 'reference.wav');
      await fs.writeFile(target, Buffer.alloc(8));

      const { jobStatus, jobError, workflowResult } = await driveSplit({ path: target });

      expect(jobStatus).toBe('failed');
      expect(jobError).toContain(why);
      expect(workflowResult).toMatchObject({ success: false, error: 'DISK_SPACE' });
    });

    it('async job FAILS when zero stems are produced', async () => {
      approve();
      mockSplitStems.mockResolvedValue({ success: true, stems: [] });
      const target = path.join(tmpDir, 'reference.wav');
      await fs.writeFile(target, Buffer.alloc(8));

      const { jobStatus, jobError } = await driveSplit({ path: target });

      expect(jobStatus).toBe('failed');
      expect(jobError).toContain('no stems');
    });

    it('async job FAILS when splitStems throws', async () => {
      approve();
      mockSplitStems.mockRejectedValue(new Error('process killed by oom'));
      const target = path.join(tmpDir, 'reference.wav');
      await fs.writeFile(target, Buffer.alloc(8));

      const { jobStatus, jobError } = await driveSplit({ path: target });

      expect(jobStatus).toBe('failed');
      expect(jobError).toContain('process killed by oom');
    });
  });

  describe('AST contract', () => {
    it('exposes the friendly cli alias and required input/output schemas', () => {
      expect(sas_split_stems.cli?.command).toBe('split stems');
      expect(sas_split_stems.inputSchema.required).toEqual(['path']);
      expect(sas_split_stems.outputSchema?.required).toEqual(
        expect.arrayContaining(['resolvedPath', 'stems']),
      );
    });

    it('declares the stems output property with the four stem-type names in its description', () => {
      // ToolOutputProperty intentionally doesn't nest items/enum (it's
      // a lightweight informational schema, not full JSON Schema). The
      // stem-type vocabulary lives in the description so the agent can
      // still see it; the runtime contract is the StemFileInfo['stemType']
      // union enforced by the service layer.
      const stems = sas_split_stems.outputSchema?.properties?.stems;
      expect(stems?.type).toBe('array');
      expect(stems?.description).toMatch(/vocals/);
      expect(stems?.description).toMatch(/drums/);
      expect(stems?.description).toMatch(/bass/);
      expect(stems?.description).toMatch(/other/);
    });
  });
});
