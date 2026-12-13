/**
 * @jest-environment node
 *
 * S-165: a Play still confirming when a Stop landed (an agent's Play + the UI's Stop) set the rule
 * engine's isPlaying back to true after the Stop — a stale "playing" the freeze guard then refused
 * on. Now the operation state gates it: a superseded Play never marks the deck playing.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect, jest } from '@jest/globals';

import type { DeckId } from '../../../shared/types/deck.types';
import { confirmDeckPlaying } from '../deck-play-confirm';

function deps(transition: boolean): { opManager: { transitionToPlaying: jest.Mock }; ruleEngine: { syncPlayingState: jest.Mock } } {
  return { opManager: { transitionToPlaying: jest.fn(() => transition) }, ruleEngine: { syncPlayingState: jest.fn() } };
}

describe('S-165: confirmDeckPlaying', () => {
  it('the Play is still the live operation (starting): the deck is marked playing', () => {
    const d = deps(true);
    expect(confirmDeckPlaying('loop-a' as DeckId, d as never)).toBe(true);
    expect(d.ruleEngine.syncPlayingState).toHaveBeenCalledWith('loop-a', true);
  });

  it('a Stop landed while it confirmed (the deck is idle): NOT marked playing — no stale flag', () => {
    const d = deps(false);
    expect(confirmDeckPlaying('loop-a' as DeckId, d as never)).toBe(false);
    expect(d.ruleEngine.syncPlayingState).not.toHaveBeenCalled();
  });

  it('runDeckPlay marks a deck playing only through the gate (no direct syncPlayingState(…, true))', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'ipc-handlers', 'deck.ts'), 'utf8');
    const start = source.indexOf('export async function runDeckPlay(');
    const end = source.indexOf('export function registerDeckHandlers(');
    const body = source.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(body).not.toMatch(/syncPlayingState\([^)]*,\s*true\)/);
    // D-674: two sites (core + loop-a); the loop-b SimpleLoopPlayer branch went with Deck B.
    expect(body.match(/confirmDeckPlaying\(/g)?.length).toBe(2);
  });
});
