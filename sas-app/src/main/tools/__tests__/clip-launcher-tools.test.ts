/**
 * clip-launcher-tools (Phase 3) — the engine's clip-launcher flag and launch quantisation.
 * D-674: they lived in deck-queue-tools.ts beside the loop-b queue tools, retired with Deck B.
 */

const mockClipLauncherSetEnabled = jest.fn();
const mockClipLauncherSetQuantisation = jest.fn();
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => ({
    clipLauncherSetEnabled: mockClipLauncherSetEnabled,
    clipLauncherSetQuantisation: mockClipLauncherSetQuantisation,
  })),
}));

const mockRequireProjectAsync = jest.fn();
jest.mock('../lib/prerequisites', () => ({
  requireProjectAsync: (...args: unknown[]) => mockRequireProjectAsync(...args),
}));

import {
  clip_launcher_set_enabled,
  clip_launcher_set_quantisation,
  clipLauncherTools,
} from '../clip-launcher-tools';

beforeEach(() => {
  jest.clearAllMocks();
  mockRequireProjectAsync.mockResolvedValue({ ok: true, project: { id: 'p1' } });
  mockClipLauncherSetEnabled.mockResolvedValue({
    ok: true,
    data: { success: true, enabled: true },
  });
  mockClipLauncherSetQuantisation.mockResolvedValue({
    ok: true,
    data: { success: true, quantisation: 'bar' },
  });
});

describe('clipLauncherTools array', () => {
  it('exports the clip-launcher pair, project-scoped + deferred (D-674: the queue tools are gone)', () => {
    expect(clipLauncherTools.map((t) => t.name)).toEqual([
      'clip_launcher_set_enabled',
      'clip_launcher_set_quantisation',
    ]);
    for (const tool of clipLauncherTools) {
      expect(tool.scope).toBe('project');
      expect(tool.deferLoading).toBe(true);
      expect(tool.emits?.length).toBeGreaterThan(0);
    }
  });
});

describe('clip_launcher_set_enabled', () => {
  it('enables clip-launcher mode and emits clip-launcher:enabled-changed', async () => {
    const result = await clip_launcher_set_enabled.handler({ enabled: true });
    expect(result.success).toBe(true);
    expect(mockClipLauncherSetEnabled).toHaveBeenCalledWith(true);
    expect(result.changes).toEqual({ enabled: true });
    expect(result.events?.[0]).toMatchObject({
      type: 'clip-launcher:enabled-changed',
      payload: { enabled: true },
    });
  });

  it('disables clip-launcher mode', async () => {
    const result = await clip_launcher_set_enabled.handler({ enabled: false });
    expect(result.success).toBe(true);
    expect(mockClipLauncherSetEnabled).toHaveBeenCalledWith(false);
    expect(result.events?.[0]).toMatchObject({
      type: 'clip-launcher:enabled-changed',
      payload: { enabled: false },
    });
  });

  it('rejects non-boolean enabled with validation_failed (engine untouched)', async () => {
    const result = await clip_launcher_set_enabled.handler({ enabled: 'yes' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('validation_failed');
    expect(mockClipLauncherSetEnabled).not.toHaveBeenCalled();
  });

  it('engine refusal returns retryable engine_unreachable', async () => {
    mockClipLauncherSetEnabled.mockResolvedValue({ ok: false, error: 'engine down' });
    const result = await clip_launcher_set_enabled.handler({ enabled: true });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('engine_unreachable');
    expect(result.remediation?.retryable).toBe(true);
  });

  it('propagates the project gate failure', async () => {
    const errorResult = {
      success: false,
      action: 'clip_launcher_set_enabled',
      message: 'no project',
      error: 'NO_PROJECT',
    };
    mockRequireProjectAsync.mockResolvedValue({ ok: false, errorResult });
    const result = await clip_launcher_set_enabled.handler({ enabled: true });
    expect(result).toBe(errorResult);
    expect(mockClipLauncherSetEnabled).not.toHaveBeenCalled();
  });
});

describe('clip_launcher_set_quantisation', () => {
  it('sets the quantisation grid and emits clip-launcher:quantisation-changed', async () => {
    mockClipLauncherSetQuantisation.mockResolvedValue({
      ok: true,
      data: { success: true, quantisation: 'fourBar' },
    });
    const result = await clip_launcher_set_quantisation.handler({ type: 'fourBar' });
    expect(result.success).toBe(true);
    expect(mockClipLauncherSetQuantisation).toHaveBeenCalledWith('fourBar');
    expect(result.changes).toEqual({ quantisation: 'fourBar' });
    expect(result.events?.[0]).toMatchObject({
      type: 'clip-launcher:quantisation-changed',
      payload: { quantisation: 'fourBar' },
    });
  });

  it('schema enum covers every LaunchQuantisationType literal', () => {
    expect(
      (clip_launcher_set_quantisation.inputSchema.properties?.type as { enum: string[] }).enum,
    ).toEqual(
      expect.arrayContaining([
        'none', 'bar', 'twoBar', 'fourBar', 'eightBar', 'beat',
        'half', 'quarter', 'eighth', 'sixteenth', 'thirtysecond',
      ]),
    );
  });

  it('rejects an unknown type with unsupported_value listing the allowed values', async () => {
    const result = await clip_launcher_set_quantisation.handler({ type: 'halfBar' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('unsupported_value');
    expect(result.remediation?.reason).toContain('bar');
    expect(result.remediation?.reason).toContain('thirtysecond');
    expect(mockClipLauncherSetQuantisation).not.toHaveBeenCalled();
  });

  it('engine refusal returns retryable engine_unreachable', async () => {
    mockClipLauncherSetQuantisation.mockResolvedValue({ ok: false, error: 'boom' });
    const result = await clip_launcher_set_quantisation.handler({ type: 'bar' });
    expect(result.success).toBe(false);
    expect(result.remediation?.category).toBe('engine_unreachable');
    expect(result.remediation?.retryable).toBe(true);
  });
});
