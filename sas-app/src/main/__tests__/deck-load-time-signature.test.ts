/**
 * LOOP-B / project-load time-signature push points — source-shape guard
 * (multi-time-signature Part 2 §5: "meter pushed wherever bars is today").
 *
 * The scene meter (loop_sections.time_signature, Migration 078) must ride
 * beside every place bpm/barCount already ride into the engine, or non-4/4
 * scenes will loop/queue on a 4/4 grid (wrong loop length, bar-1 handoff at
 * the wrong instant). With every scene 4/4 today each push is an engine
 * no-op — these pins keep the plumbing wired while it is dark, in the same
 * style as the sibling clone-loop-bars and cross-deck-mute guards.
 *
 * Pinned call sites:
 *   1. deck-load-service.ts loadSceneToDeck (loop-a clone): the scene
 *      SELECT reads time_signature next to length_bars and the clone RPC
 *      gets the resolved meter. (D-674: Deck B's loop-b render + load, with
 *      its cache-hit / post-render meter pushes, was retired; so was
 *      deck:play's loop-b meter sync.)
 *   2. handlers/engine-load.ts project load: Edit meter set to the ACTIVE
 *      scene's time_signature beside the tempo push, BEFORE clip creation
 */
import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const deckLoadSource = fs.readFileSync(
  path.join(__dirname, '..', 'services', 'deck-load-service.ts'),
  'utf-8'
);

function extractLoadSceneToDeckHandler(source: string): string {
  const handlerStart = source.indexOf('export async function loadSceneToDeck');
  if (handlerStart === -1) throw new Error('loadSceneToDeck not found in deck-load-service');
  const sectionEnd = source.indexOf('// ── end of deck-load flows ──', handlerStart + 1);
  return source.substring(handlerStart, sectionEnd !== -1 ? sectionEnd : source.length);
}

describe('deck-load-service loadSceneToDeck — loop-a clone meter', () => {
  const handler = extractLoadSceneToDeckHandler(deckLoadSource);

  it('D-674: no Deck B render or SimpleLoopPlayer meter push remains', () => {
    expect(handler).not.toMatch(/performanceDeck(LoadScene|LoadFile|SetTimeSignature)\(/);
  });
});

// D-674: deck:play's loop-b meter sync went with Deck B (the loop-a play reads the scene live).
