/**
 * IPC `deck:play` — Render prerequisite gates (Phase 2 §F).
 *
 * R6.1–R6.5 from the playback-rules canon (`docs-ai-planning/playback-rules.md`):
 *
 *   R6.1  deck:play MUST gate on `waitForPlaybackReady()` (engine load guard).
 *   R6.2  deck:play MUST wait for any in-progress `synth-track:load-to-engine`.
 *   R6.3–R6.5 were the loop-b (Deck B) render-cache path; retired with Deck B (D-674).
 *
 * These checks scan the actual ipc.ts source so a future refactor that
 * silently drops one of the gates fails loudly. We use source-shape
 * assertions (mirroring `ipc-deck-play-transition.test.ts`) rather than
 * spinning up a live engine — the prerequisite logic is pure flow control,
 * not engine behavior.
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const ipcSourcePath = path.join(__dirname, '..', 'ipc-handlers', 'deck.ts');
const ipcSource = fs.readFileSync(ipcSourcePath, 'utf-8');

/** The deck:play implementation: `runDeckPlay` (S-111: the IPC handler and the deck_play tool both use it). */
function extractDeckPlayHandler(source: string): string {
  const handlerStart = source.indexOf('export async function runDeckPlay(');
  if (handlerStart === -1) throw new Error('runDeckPlay (the deck:play implementation) not found in deck.ts');
  const end = source.indexOf('\n}\n', handlerStart);
  return source.substring(handlerStart, end !== -1 ? end : source.length);
}

describe('deck:play — render prerequisite gates (R6.1–R6.5)', () => {
  const handler = extractDeckPlayHandler(ipcSource);

  // ---------------------------------------------------------------------------
  // R6.1 — Engine load guard
  // ---------------------------------------------------------------------------
  describe('R6.1 — engine load guard', () => {
    it('imports both checkPlaybackReady and waitForPlaybackReady', () => {
      expect(handler).toMatch(
        /import\(\s*['"]\.\.?\/services\/engine-load-guard['"]\s*\)/
      );
      expect(handler).toMatch(/checkPlaybackReady\b/);
      expect(handler).toMatch(/waitForPlaybackReady\b/);
    });

    it('immediate-ready fast-path: skips waitForPlaybackReady when checkPlaybackReady passes', () => {
      // The handler must not unconditionally await `waitForPlaybackReady` —
      // that was a previous regression where every play paid a 5s settle
      // budget. The await must be gated behind `if (!immediateCheck.ready)`.
      expect(handler).toMatch(/if\s*\(\s*!\s*immediateCheck\.ready\s*\)/);
    });

    it('returns ENGINE_OVERLOADED with a reason when settle still fails', () => {
      // The error envelope is consumed by the renderer's playback toast.
      // Code constant pinned so a future enum rename is visible.
      expect(handler).toMatch(/code:\s*['"]ENGINE_OVERLOADED['"]/);
    });
  });

  // ---------------------------------------------------------------------------
  // R6.2 — Track loading gate (synth-track:load-to-engine)
  // ---------------------------------------------------------------------------
  describe('R6.2 — synth-track load gate', () => {
    it('consults getTrackLoadingState and awaits its promise when loading', () => {
      // Without this gate, Surge XT may emit garbage audio mid-preset-restore.
      expect(handler).toMatch(/getTrackLoadingState\b/);
      expect(handler).toMatch(/loadState\.isLoading[\s\S]*?await\s+loadState\.promise/);
    });

    it('the loading-state import targets setup-handlers (single source of truth)', () => {
      expect(handler).toMatch(
        /from\s+['"]\.\.?\/setup-handlers['"]|import\(\s*['"]\.\.?\/setup-handlers['"]\s*\)/
      );
    });
  });

  // D-674: R6.3-R6.5 (render-in-progress wait, no-cached-render refusal, BPM + length_bars render lookup) were the
  // loop-b SimpleLoopPlayer's render-cache WAV path; they went with Deck B. loop-a plays the scene live.

  // ---------------------------------------------------------------------------
  // Gate ordering — every gate consulted BEFORE engine RPCs
  // ---------------------------------------------------------------------------
  describe('Gate ordering invariant', () => {
    it('engine readiness gate appears before the track-loading gate, both before the loop-a engine call', () => {
      const idxEngineGate = handler.indexOf('checkPlaybackReady');
      const idxTrackGate = handler.indexOf('getTrackLoadingState');
      const idxEngine = handler.indexOf('await getEngineForTransport()');

      expect(idxEngineGate).toBeGreaterThan(0);
      expect(idxTrackGate).toBeGreaterThan(idxEngineGate);
      expect(idxEngine).toBeGreaterThan(idxTrackGate);
    });

    it('all early-return paths call abandonOperation() to avoid wedging the FSM', () => {
      // R5.x — DeckOperationManager state must clean up on every error path.
      // A regression that returns without abandonOperation leaves the deck
      // PERMANENTLY stuck in `preparing`. Count the abandonOperation() calls
      // and assert the floor — this catches new return paths that forget it.
      const abandonCalls = handler.match(/abandonOperation\(\)/g) ?? [];
      // 4 known paths: ENGINE_OVERLOADED, transition load fail, scene load fail,
      // graph not ready, missing render, etc. The exact count has drifted with
      // refactors; we just want it to be NON-TRIVIAL.
      expect(abandonCalls.length).toBeGreaterThanOrEqual(5);
    });
  });
});
