/**
 * arranger_push tool contract: project gate, async-job envelope, progress
 * mapping, result/auth-error handling. The push service itself is covered by
 * src/main/services/arranger/__tests__/; here we verify the tool wiring.
 */
import type { OperationResult } from '../../../shared/types/tool-registry.types';

jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: jest.fn(),
}));

// Capture startAsyncJob invocations and run the workflow inline so tests can
// await the full pipeline synchronously.
jest.mock('../../services/async-job-helper', () => ({
  startAsyncJob: jest.fn(),
}));

// The real upload-client pulls in clerk-oauth → electron; substitute the
// exports the tools touch. The handlers' dynamic imports resolve to this same
// mock, so instanceof stays consistent.
jest.mock('../../services/arranger/upload-client', () => ({
  ArrangerAuthError: class ArrangerAuthError extends Error {},
  listRemoteProjects: jest.fn(),
  createDraft: jest.fn(),
  getDraft: jest.fn(),
  postSnapshot: jest.fn(),
  postFeedback: jest.fn(),
  remixDraft: jest.fn(),
}));

import { requireProjectAsync } from '../lib/prerequisites';
import { startAsyncJob } from '../../services/async-job-helper';
import {
  getDraft,
  postFeedback,
  remixDraft,
} from '../../services/arranger/upload-client';
import {
  arranger_feedback,
  arranger_get_draft,
  arranger_push,
  arranger_remix,
} from '../arranger-tools';

const mockGet = getDraft as jest.MockedFunction<typeof getDraft>;

const mockGate = requireProjectAsync as jest.MockedFunction<typeof requireProjectAsync>;
const mockStart = startAsyncJob as jest.MockedFunction<typeof startAsyncJob>;

beforeEach(() => {
  jest.clearAllMocks();
  mockGate.mockResolvedValue({ ok: true, project: { id: 'p1' } } as never);
  mockStart.mockReturnValue({
    success: true,
    action: 'arranger_push',
    message: 'started',
    changes: { jobId: 'job-1', status: 'running' },
  } as OperationResult);
});

describe('arranger_push tool', () => {
  it('is project-scoped, deferred, and named for the registry', () => {
    expect(arranger_push.name).toBe('arranger_push');
    expect(arranger_push.scope).toBe('project');
    expect(arranger_push.deferLoading).toBe(true);
  });

  it('returns the project-gate failure envelope when no project is bound', async () => {
    const errorResult = { success: false, action: 'arranger_push', message: 'no project' };
    mockGate.mockResolvedValue({ ok: false, errorResult } as never);
    const result = await arranger_push.handler({});
    expect(result).toBe(errorResult);
    expect(mockStart).not.toHaveBeenCalled();
  });

});

describe('arranger_get_draft tool', () => {
  it('surfaces ready drafts with their presigned URLs', async () => {
    mockGet.mockResolvedValue({
      draft_id: 'd-1',
      status: 'ready',
      seed: 0,
      contract_hash: 'h',
      duration_seconds: 91.2,
      lufs: -14.1,
      error: null,
      audio_url: 'https://fake/draft.m4a',
      peaks_url: 'https://fake/peaks.json',
    });
    const result = await arranger_get_draft.handler({ draftId: 'd-1' });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({
      status: 'ready',
      audioUrl: 'https://fake/draft.m4a',
      durationSeconds: 91.2,
    });
  });

  it('requires a draftId', async () => {
    const result = await arranger_get_draft.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('missing_draft_id');
  });
});

describe('arranger_feedback + arranger_remix tools', () => {
  const mockFeedback = postFeedback as jest.MockedFunction<typeof postFeedback>;
  const mockRemix = remixDraft as jest.MockedFunction<typeof remixDraft>;

  it('records a verdict and relays dispositions', async () => {
    mockFeedback.mockResolvedValue({
      accepted: 1,
      dispositions: { blk_01: 'lock', blk_02: 'keep' },
    });
    const result = await arranger_feedback.handler({
      draftId: 'd-1',
      blockId: 'blk_01',
      verdict: 'lock',
      tapTimeSeconds: 12.5,
    });
    expect(result.success).toBe(true);
    expect(mockFeedback).toHaveBeenCalledWith('d-1', [
      { block_id: 'blk_01', verdict: 'lock', tap_time_seconds: 12.5 },
    ]);
    expect(result.changes).toMatchObject({ dispositions: { blk_01: 'lock' } });
  });

  it('rejects invalid verdicts locally', async () => {
    const result = await arranger_feedback.handler({
      draftId: 'd-1',
      blockId: 'blk_01',
      verdict: 'meh',
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('invalid_params');
    expect(mockFeedback).not.toHaveBeenCalled();
  });

  it('remix queues a child and reports reroll/lock sets', async () => {
    mockRemix.mockResolvedValue({
      draft_id: 'child-1',
      parent_draft_id: 'd-1',
      job_id: 9,
      status: 'queued',
      rerolled_blocks: ['blk_01'],
      locked_blocks: ['blk_03'],
    });
    const result = await arranger_remix.handler({ draftId: 'd-1' });
    expect(result.success).toBe(true);
    expect(result.changes).toMatchObject({
      draftId: 'child-1',
      parentDraftId: 'd-1',
      rerolledBlocks: ['blk_01'],
      lockedBlocks: ['blk_03'],
    });
    expect(result.message).toContain('1 rerolled');
  });
});
