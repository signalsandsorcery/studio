/**
 * RenderStateService — Phase 3 #3 scaffold tests.
 *
 * Pins the four-state classifier (NONE / RENDERING / READY / STALE) that
 * deck:play paths will consume. The deck:play handler migration lands as
 * a follow-up; these tests lock the contract today.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import {
  RenderStateService,
  type RenderBackend,
  configureRenderStateService,
  getRenderStateService,
  resetRenderStateServiceForTests,
} from '../render-state-service';

function makeBackend(overrides: Partial<RenderBackend> = {}): RenderBackend {
  return {
    getRender: jest.fn().mockReturnValue(null) as RenderBackend['getRender'],
    isInProgress: jest.fn().mockReturnValue(false) as RenderBackend['isInProgress'],
    ...overrides,
  };
}

const CRITERIA = { sourceId: 'scene-a', sourceType: 'scene' as const, bpm: 120, bars: 4 };

describe('RenderStateService', () => {
  beforeEach(() => {
    resetRenderStateServiceForTests();
  });

  describe('getStatus', () => {
    it('returns RENDERING when backend.isInProgress is true', () => {
      const backend = makeBackend({ isInProgress: jest.fn().mockReturnValue(true) as RenderBackend['isInProgress'] });
      const svc = new RenderStateService(backend);

      const result = svc.getStatus(CRITERIA);
      expect(result.status).toBe('RENDERING');
      expect(result.filePath).toBeNull();
    });

    it('returns NONE when no render exists and not in progress', () => {
      const svc = new RenderStateService(makeBackend());
      const result = svc.getStatus(CRITERIA);
      expect(result.status).toBe('NONE');
      expect(result.renderId).toBeNull();
      expect(result.filePath).toBeNull();
    });

    it('returns READY when a fresh render exists', () => {
      const backend = makeBackend({
        getRender: jest.fn().mockReturnValue({
          renderId: 'r1',
          filePath: '/tmp/scene-a.wav',
          isStale: false,
          bpm: 120,
          bars: 4,
        }) as RenderBackend['getRender'],
      });
      const svc = new RenderStateService(backend);

      const result = svc.getStatus(CRITERIA);
      expect(result.status).toBe('READY');
      expect(result.renderId).toBe('r1');
      expect(result.filePath).toBe('/tmp/scene-a.wav');
      expect(result.bpm).toBe(120);
      expect(result.bars).toBe(4);
    });

    it('returns STALE when render exists but isStale is true', () => {
      const backend = makeBackend({
        getRender: jest.fn().mockReturnValue({
          renderId: 'r2',
          filePath: '/tmp/old.wav',
          isStale: true,
          bpm: 120,
          bars: 4,
        }) as RenderBackend['getRender'],
      });
      const svc = new RenderStateService(backend);

      const result = svc.getStatus(CRITERIA);
      expect(result.status).toBe('STALE');
      expect(result.filePath).toBe('/tmp/old.wav');
    });

    it('RENDERING precedes any cached lookup (in-progress wins over stale row)', () => {
      // If a re-render is in flight, the cached render row is by definition
      // about to be replaced — return RENDERING so the caller waits rather
      // than loads the about-to-be-overwritten WAV.
      const backend = makeBackend({
        isInProgress: jest.fn().mockReturnValue(true) as RenderBackend['isInProgress'],
        getRender: jest.fn().mockReturnValue({
          renderId: 'old',
          filePath: '/tmp/old.wav',
          isStale: false,
          bpm: 120,
          bars: 4,
        }) as RenderBackend['getRender'],
      });
      const svc = new RenderStateService(backend);
      expect(svc.getStatus(CRITERIA).status).toBe('RENDERING');
    });

    it('passes the bpm + bars criteria through to the backend (R6.5)', () => {
      const getRender = jest.fn().mockReturnValue(null) as RenderBackend['getRender'];
      const svc = new RenderStateService(makeBackend({ getRender }));

      svc.getStatus({ sourceId: 's', sourceType: 'scene', bpm: 140, bars: 8 });
      expect(getRender).toHaveBeenCalledWith(
        expect.objectContaining({ sourceId: 's', bpm: 140, bars: 8 }),
      );
    });
  });

  describe('ensureRenderReady (R6.4 — Phase 3 #3 follow-up)', () => {
    // Today the stub returns the current status. When the auto-render-then-play
    // implementation lands, this should:
    //   - NONE   → call backend.triggerRender, wait, return READY
    //   - STALE  → call backend.triggerRender (re-render), wait, return READY
    //   - RENDERING → wait for completion, return READY
    //   - READY  → return READY immediately
    //
    // For now we just pin that the stub behaves identically to getStatus
    // so callers can rely on the await contract being non-throwing.
    it('mirrors getStatus today (no auto-render yet)', async () => {
      const svc = new RenderStateService(makeBackend());
      const status = await svc.ensureRenderReady(CRITERIA);
      expect(status.status).toBe('NONE');
    });

    it('returns READY when the backend has a fresh render (no work to do)', async () => {
      const backend = makeBackend({
        getRender: jest.fn().mockReturnValue({
          renderId: 'r', filePath: '/x.wav', isStale: false, bpm: 120, bars: 4,
        }) as RenderBackend['getRender'],
      });
      const svc = new RenderStateService(backend);
      const status = await svc.ensureRenderReady(CRITERIA);
      expect(status.status).toBe('READY');
    });
  });

  describe('singleton wiring', () => {
    it('throws when accessed before configuration', () => {
      expect(() => getRenderStateService()).toThrow(/not configured/);
    });

    it('returns the configured instance', () => {
      const svc = configureRenderStateService(makeBackend());
      expect(getRenderStateService()).toBe(svc);
    });

    it('reset clears the singleton', () => {
      configureRenderStateService(makeBackend());
      resetRenderStateServiceForTests();
      expect(() => getRenderStateService()).toThrow();
    });
  });
});
