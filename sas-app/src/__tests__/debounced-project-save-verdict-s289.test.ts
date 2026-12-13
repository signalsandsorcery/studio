/**
 * S-289 — the autosave reads the save's REAL verdict. A failed write comes back as a RESULT
 * `{ success: false }`; before, the autosave read `ok` (true), logged metrics ok:true and ran the
 * post-save blob refresh against a file that was never written. Now: a write failure (or today's
 * code-less `success: false`) warns ONCE per kind until a save succeeds again, never retries itself,
 * and skips the post-save refresh; SAVE_NOTHING_TO_SAVE is quiet.
 */
jest.mock('../main/services/deck-operation-manager', () => ({
  getDeckOperationManager: () => ({ isAnyDeckBusy: () => false }),
}));
jest.mock('../main/services/metrics-logger', () => ({ logMetricsEvent: jest.fn() }));
jest.mock('../main/services/engine-save-guard', () => ({ isEngineSaveSuppressed: () => false }));
const mockRunRefresh = jest.fn(async () => undefined);
jest.mock('../main/services/post-save-blob-refresh', () => ({
  hasPostSaveBlobRefreshes: () => true,
  runPostSaveBlobRefreshes: (...a: unknown[]) => mockRunRefresh(...(a as [])),
}));
jest.mock('../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1' }) },
}));

import { scheduleProjectSave, __resetDebouncedProjectSaveForTesting } from '../main/services/debounced-project-save';
import { logMetricsEvent } from '../main/services/metrics-logger';
import type { EngineClient } from '../audio-engine/engine-client';

/** One scheduled autosave runs within its debounce, and back-to-back saves are spaced ≥ 5 s apart. */
const ONE_SAVE_MS = 6_000;
type SaveReply = { ok: boolean; data?: Record<string, unknown>; error?: string };

function engineReplying(...replies: SaveReply[]): { engine: EngineClient; projectSave: jest.Mock } {
  let i = 0;
  const projectSave = jest.fn(async () => replies[Math.min(i++, replies.length - 1)]);
  return { engine: { projectSave } as unknown as EngineClient, projectSave };
}

async function autosave(engine: EngineClient): Promise<void> {
  scheduleProjectSave(engine);
  await jest.advanceTimersByTimeAsync(ONE_SAVE_MS);
}

describe('autosave verdict (S-289)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers();
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    (logMetricsEvent as unknown as jest.Mock).mockClear();
    mockRunRefresh.mockClear();
  });
  afterEach(() => {
    __resetDebouncedProjectSaveForTesting();
    warn.mockRestore();
    jest.useRealTimers();
  });
  const saveWarnings = (): string[] => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('[debouncedProjectSave] Save FAILED'));

  it("today's engine (success:false, no code): a write failure — warned once, metrics ok:false, no post-save refresh, no retry", async () => {
    const { engine, projectSave } = engineReplying({ ok: true, data: { success: false } });
    await autosave(engine);
    await autosave(engine);
    expect(projectSave).toHaveBeenCalledTimes(2); // one per scheduled save — nothing retries on its own
    expect(saveWarnings()).toEqual([expect.stringContaining('FAILED (SAVE_WRITE_FAILED)')]);
    expect((logMetricsEvent as unknown as jest.Mock).mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({ ok: false, errorCode: 'SAVE_WRITE_FAILED' }),
      expect.objectContaining({ ok: false, errorCode: 'SAVE_WRITE_FAILED' }),
    ]);
    expect(mockRunRefresh).not.toHaveBeenCalled();
  });

  it('S-265 SAVE_WRITE_FAILED: warned once; a success re-arms the warning', async () => {
    const failed = { ok: true, data: { success: false, errorCode: 'SAVE_WRITE_FAILED', error: 'No space left on device' } };
    const { engine } = engineReplying(failed, failed, { ok: true, data: { success: true } }, failed);
    await autosave(engine);
    await autosave(engine);
    expect(saveWarnings()).toHaveLength(1);
    await autosave(engine); // saved
    expect(mockRunRefresh).toHaveBeenCalledTimes(1);
    await autosave(engine); // failed again: told again
    expect(saveWarnings()).toHaveLength(2);
    expect(saveWarnings()[1]).toContain('No space left on device');
  });

  it('S-265 SAVE_NOTHING_TO_SAVE (an untitled project): quiet, no post-save refresh', async () => {
    const { engine } = engineReplying({ ok: true, data: { success: false, errorCode: 'SAVE_NOTHING_TO_SAVE' } });
    await autosave(engine);
    expect(saveWarnings()).toEqual([]);
    expect(mockRunRefresh).not.toHaveBeenCalled();
    expect((logMetricsEvent as unknown as jest.Mock).mock.calls[0][1]).toEqual(expect.objectContaining({ ok: false, errorCode: 'SAVE_NOTHING_TO_SAVE' }));
  });

  it('a real save: metrics ok:true and the post-save refresh runs (unchanged)', async () => {
    const { engine } = engineReplying({ ok: true, data: { success: true, flushMs: 1, xmlMs: 1, writeMs: 1, pluginsFlushed: 0 } });
    await autosave(engine);
    expect(saveWarnings()).toEqual([]);
    expect((logMetricsEvent as unknown as jest.Mock).mock.calls[0][1]).toEqual(expect.objectContaining({ ok: true }));
    expect(mockRunRefresh).toHaveBeenCalledTimes(1);
  });
});
