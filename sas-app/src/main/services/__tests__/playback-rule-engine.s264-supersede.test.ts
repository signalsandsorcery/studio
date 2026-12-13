/**
 * S-264 — the deck-play chokepoint and the arrangement's Play (S-256 §4a).
 *
 *  (1) PlaybackRuleEngine.prepareForPlayback (every deck Play — the buttons, deck:play, the deck
 *      tools) supersedes an arrangement Play still queued or rendering, through the leaf hook;
 *  (3) the rule engine counts the arrangement taking the output (its Play, or the engine's
 *      playbackOwnerChanged), and the deck Play's confirm loop stops waiting when that count moves —
 *      instead of polling isPlaying=false for 15 s (the 15.8 s TIMEOUT).
 * Harness: playback-rule-engine.single-output.test.ts (mock engine).
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { getPlaybackRuleEngine, resetPlaybackRuleEngine, type PlaybackRuleEngine } from '../playback-rule-engine';
import { registerArrangementPlaySuperseder } from '../arranger/arrangement-play-supersede';

jest.mock('../deck-operation-manager', () => {
  throw new Error('DeckOperationManager not available in unit tests');
});

type Ok = { ok: boolean; data?: unknown; error?: string };
const ok = (): Promise<Ok> => Promise.resolve({ ok: true });

function createMockEngine(): Record<string, jest.Mock<(...args: unknown[]) => Promise<Ok>>> {
  return {
    deckStop: jest.fn(ok),
    deckStopAll: jest.fn(ok),
    deckMute: jest.fn(ok),
    deckUnmute: jest.fn(ok),
    setSceneMute: jest.fn(ok),
    activateScene: jest.fn(ok),
    clearAllSolos: jest.fn(ok),
    setTrackSolo: jest.fn(ok),
    midiPanic: jest.fn(ok),
    performanceDeckStopAndReset: jest.fn(ok),
    performanceDeckClearQueue: jest.fn(ok),
    getSceneList: jest.fn((): Promise<Ok> => Promise.resolve({ ok: true, data: [{ id: 'scene-engine-a', name: 'scene-a', trackIds: ['t1'] }] })),
    getTrackList: jest.fn((): Promise<Ok> => Promise.resolve({ ok: true, data: [] })),
  };
}

const projectBinding = {
  getSceneTracks: async (): Promise<Array<{ id: string; engine_track_id: string }>> => [{ id: '1', engine_track_id: 't1' }],
  getTransitionTracks: async (): Promise<Array<{ id: string; engine_track_id: string }>> => [],
  getAllTransitionTrackEngineIds: async (): Promise<string[]> => [],
  getAllSceneTrackEngineIds: async (): Promise<string[]> => ['t1'],
  getCurrentProject: (): { activeSceneId: string | null; targetSceneId: string | null } => ({ activeSceneId: 'scene-a', targetSceneId: null }),
};

describe('S-264 in the rule engine', () => {
  let rules: PlaybackRuleEngine;
  let superseded: string[];
  let unregister: () => void;

  beforeEach(async () => {
    resetPlaybackRuleEngine();
    rules = getPlaybackRuleEngine();
    rules.initialize(
      createMockEngine() as unknown as Parameters<PlaybackRuleEngine['initialize']>[0],
      projectBinding as unknown as Parameters<PlaybackRuleEngine['initialize']>[1]
    );
    await rules.initializeFromProject({ activeSceneId: 'scene-a', targetSceneId: null });
    await rules.setActiveContent('loop-a', 'scene', 'scene-a');
    superseded = [];
    unregister = registerArrangementPlaySuperseder((reason: string) => superseded.push(reason));
  });
  afterEach(() => {
    unregister();
    resetPlaybackRuleEngine();
  });

  it.each(['loop-a', 'loop-b'] as const)('(1) a %s Play supersedes a pending arrangement Play, before anything else', async (deckId) => {
    await rules.prepareForPlayback(deckId);
    expect(superseded).toEqual([`deck play (${deckId})`]);
  });

  it('(3) the arrangement taking the output moves the takeover count — its Play and the engine handoff', () => {
    const start = rules.arrangementTakeoverCount?.() ?? -1;
    expect(start).toBe(0);
    rules.onArrangementPlayStarted({ transport: true, loopA: true, loopB: false, preview: false });
    expect(rules.arrangementTakeoverCount?.()).toBe(1);
    rules.onPlaybackOwnerChanged({ owner: 'composition', reason: 'deck play' } as Parameters<PlaybackRuleEngine['onPlaybackOwnerChanged']>[0]);
    expect(rules.arrangementTakeoverCount?.()).toBe(1); // a composition start is not a takeover
    rules.onPlaybackOwnerChanged({ owner: 'arrangement', reason: 'arrangement play' } as Parameters<PlaybackRuleEngine['onPlaybackOwnerChanged']>[0]);
    expect(rules.arrangementTakeoverCount?.()).toBe(2);
  });
});

describe('(3) the deck Play confirm loop', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../ipc-handlers/deck.ts'), 'utf8');
  const loopAt = source.indexOf('while (Date.now() - playStartTime < maxWaitMs) {');
  const loopBody = source.slice(loopAt, source.indexOf('transportGetState()', loopAt));

  it('reads the takeover count when the Play starts, before its prepareForPlayback', () => {
    const counted = source.indexOf('const takeoversAtStart = ruleEngine.arrangementTakeoverCount');
    expect(counted).toBeGreaterThan(0);
    expect(counted).toBeLessThan(source.indexOf('ruleEngine.prepareForPlayback('));
  });

  it('checks for a takeover on every poll, before the transport read, and gives up with ARRANGEMENT_TOOK_OUTPUT', () => {
    expect(loopAt).toBeGreaterThan(0);
    expect(loopBody).toContain('if (arrangementTookOver())');
    expect(loopBody).toContain("code: 'ARRANGEMENT_TOOK_OUTPUT'");
    expect(loopBody).toContain('abandonOperation()');
  });
});
