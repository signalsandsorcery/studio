/**
 * Tests for scan_audio_directory and import_samples_by_criteria.
 *
 * Focuses on the agent-contract envelope (typed remediations, prerequisite
 * gating) and the criteria-filter logic. The walker + analyze loop is
 * exercised in the manual end-to-end verification documented in the plan
 * file — covering it here would require mocking fs.readdir, extractAudioFeatures,
 * SampleIngestionService, requireConsent, and the workflow-progress-bus all
 * at once, which would test the mocks more than the code.
 */

const mockProjectBindingService = {
  getCurrentProject: jest.fn<any>(),
};
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (...args: unknown[]) =>
      mockProjectBindingService.getCurrentProject(...args),
  },
}));

const mockRequireConsent = jest.fn<any>();
jest.mock('../../services/agent-consent', () => ({
  requireConsent: (...args: unknown[]) => mockRequireConsent(...args),
}));

const mockExtractAudioFeatures = jest.fn<any>();
jest.mock('../../services/audio-feature-service', () => ({
  extractAudioFeatures: (...args: unknown[]) => mockExtractAudioFeatures(...args),
}));

const mockImportSingleFile = jest.fn<any>();
jest.mock('../../services/sample-ingestion-service', () => ({
  getSampleIngestionService: jest.fn<any>().mockReturnValue({
    importSingleFile: (...args: unknown[]) => mockImportSingleFile(...args),
  }),
}));

const mockEmitWorkflowProgress = jest.fn<any>();
jest.mock('../../services/workflow-progress-bus', () => ({
  emitWorkflowProgress: (...args: unknown[]) => mockEmitWorkflowProgress(...args),
}));

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  scan_audio_directory,
  import_samples_by_criteria,
} from '../sample-scan-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockProjectBindingService.getCurrentProject.mockReturnValue({
    id: 'project-1',
    name: 'Test Project',
  });
  mockRequireConsent.mockResolvedValue({ approved: true });
});

describe('scan_audio_directory — input validation', () => {
  it('refuses when no project is bound', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    const result = await scan_audio_directory.handler({ rootPath: '/tmp' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
  });

  it('refuses when rootPath is missing or not a string', async () => {
    const r1 = await scan_audio_directory.handler({});
    expect(r1.success).toBe(false);
    expect(r1.error).toBe('missing_rootPath');

    const r2 = await scan_audio_directory.handler({ rootPath: 123 });
    expect(r2.success).toBe(false);
    expect(r2.error).toBe('missing_rootPath');
  });

  it('returns consent_denied when the user cancels the consent dialog', async () => {
    mockRequireConsent.mockResolvedValueOnce({ approved: false });
    const result = await scan_audio_directory.handler({ rootPath: '/tmp' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('consent_denied');
  });
});

describe('import_samples_by_criteria — input validation', () => {
  it('refuses when no project is bound', async () => {
    mockProjectBindingService.getCurrentProject.mockReturnValue(null);
    const result = await import_samples_by_criteria.handler({
      rootPath: '/tmp',
      bpm: 120,
    });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('no_project_bound');
  });

  it('refuses when no filter criteria are provided', async () => {
    const result = await import_samples_by_criteria.handler({ rootPath: '/tmp' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('missing_criteria');
    expect(result.suggestion).toMatch(/import_samples/);
  });

  it('accepts bpm-only criteria', async () => {
    // We won't reach the import loop — consent is denied here so it bails
    // before walking, which is enough to prove the criteria-validation gate
    // passed (it returned consent_denied, not missing_criteria).
    mockRequireConsent.mockResolvedValueOnce({ approved: false });
    const result = await import_samples_by_criteria.handler({
      rootPath: '/tmp',
      bpm: 120,
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('consent_denied');
  });

  it('accepts keyTonic-only criteria', async () => {
    mockRequireConsent.mockResolvedValueOnce({ approved: false });
    const result = await import_samples_by_criteria.handler({
      rootPath: '/tmp',
      keyTonic: 'C',
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('consent_denied');
  });

  it('accepts keyMode-only criteria', async () => {
    mockRequireConsent.mockResolvedValueOnce({ approved: false });
    const result = await import_samples_by_criteria.handler({
      rootPath: '/tmp',
      keyMode: 'minor',
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('consent_denied');
  });

  it('rejects keyMode values other than major/minor', async () => {
    // Invalid keyMode is silently dropped (not part of criteria),
    // so this should hit the missing-criteria branch since bpm/keyTonic
    // aren't passed either.
    const result = await import_samples_by_criteria.handler({
      rootPath: '/tmp',
      keyMode: 'dorian',
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('missing_criteria');
  });
});

describe('tool metadata', () => {
  it('scan_audio_directory is deferred + project-scoped at registration', () => {
    expect(scan_audio_directory.deferLoading).toBe(true);
    expect(scan_audio_directory.name).toBe('scan_audio_directory');
    expect(scan_audio_directory.inputSchema?.required).toEqual(['rootPath']);
  });

  it('import_samples_by_criteria is deferred + lists rootPath as required', () => {
    expect(import_samples_by_criteria.deferLoading).toBe(true);
    expect(import_samples_by_criteria.name).toBe('import_samples_by_criteria');
    expect(import_samples_by_criteria.inputSchema?.required).toEqual(['rootPath']);
  });
});
