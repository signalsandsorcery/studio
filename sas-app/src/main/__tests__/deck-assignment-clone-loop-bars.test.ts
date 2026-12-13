/**
 * `deck-assignment:load-scene-to-deck` clone-loop-bars regression guard.
 *
 * Pre-fix bug: the C++ DeckManager::cloneSceneToDeck used to read
 * `deck->getLoopBars()` synchronously, but the upstream
 * `engine.deckSetLoopBars(...)` queues asynchronously. The result was that
 * cloned clip loop ranges (setLoopRangeBeats) were pinned at the deck's
 * stale loopBars (typically 4), so 8/16-bar scenes on loop-a would play
 * their first 4 bars audibly, then go silent until the transport looped.
 *
 * Fix: pass the scene's `length_bars` explicitly to `cloneSceneToDeck`
 * so the per-clip loop range is set deterministically, regardless of what
 * the deck's queued loopBars happens to be at the moment.
 *
 * This test pins the source-shape of the TS callsites that carry the new
 * argument:
 *
 *   1. setup-handlers.ts resolves length_bars BEFORE the clone call and
 *      passes it as the third argument to cloneSceneToDeck.
 *   2. engine-client.ts forwards `loopBars` in the JSON-RPC payload.
 *
 * The C++ side is verified separately by exercising the engine in
 * integration tests + manual playback verification (the bug only
 * manifests against the native binary).
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

// cloneSceneToDeck / deck.* RPCs were extracted to the deck-clip-launcher mixin
// (god-file split W8).
const tractionEnginePath = path.join(
  __dirname,
  '..',
  '..',
  'audio-engine',
  'engine-mixins',
  'deck-clip-launcher.ts'
);
const tractionEngineSource = fs.readFileSync(tractionEnginePath, 'utf-8');

describe('EngineClient.cloneSceneToDeck — JSON-RPC payload shape', () => {
  it('declares loopBars as a required parameter (and timeSignature as optional)', () => {
    // The signature must include `loopBars: number` (not optional). A
    // refactor that makes it optional would let stale callers send no
    // bars value, defaulting to the C++ fallback of 4 — which is
    // exactly the bug we just fixed. `timeSignature` is deliberately
    // OPTIONAL: omitted → wire params omitted → engine default 4/4
    // (old-engine compatible).
    const cloneFnMatch = tractionEngineSource.match(
      /async cloneSceneToDeck\(([\s\S]*?)\)\s*:\s*Promise/
    );
    expect(cloneFnMatch).not.toBeNull();
    const params = cloneFnMatch![1];
    expect(params).toMatch(/sourceSceneId\s*:\s*string/);
    expect(params).toMatch(/deckId\s*:\s*string/);
    expect(params).toMatch(/loopBars\s*:\s*number/);
    // Guard against accidentally making it optional (`loopBars?: number`).
    expect(params).not.toMatch(/loopBars\?\s*:/);
    expect(params).toMatch(/timeSignature\?\s*:\s*string/);
  });

  it('forwards loopBars in the JSON-RPC params and the meter only when supplied', () => {
    // Pin the actual payload shape so a typo in a field name would be
    // caught here rather than at runtime against the engine. The base
    // params object always carries sourceSceneId/deckId/loopBars; the
    // meter joins as timeSigNumerator/timeSigDenominator ONLY inside the
    // `timeSignature !== undefined` branch.
    const fnStart = tractionEngineSource.indexOf('async cloneSceneToDeck(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = tractionEngineSource.slice(fnStart, tractionEngineSource.indexOf("'deck.cloneScene'", fnStart) + 40);
    expect(fnBody).toMatch(/\{\s*sourceSceneId,\s*deckId,\s*loopBars,?\s*\}/);
    expect(fnBody).toMatch(/if\s*\(timeSignature !== undefined\)/);
    expect(fnBody).toMatch(/params\.timeSigNumerator\s*=\s*meter\.num/);
    expect(fnBody).toMatch(/params\.timeSigDenominator\s*=\s*meter\.den/);
    expect(fnBody).toMatch(/'deck\.cloneScene'/);
  });
});
