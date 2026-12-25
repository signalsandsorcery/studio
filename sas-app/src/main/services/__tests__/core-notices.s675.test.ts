/**
 * @jest-environment node
 *
 * S-675 (the D-468 edge app:core-notices <- core:notices, after S-563): what the engine core (`l2-package` afd07561,
 * plus the S-669 branch's `pluginChainLoadUnavailable`) now sends that the app fell silent or wrong on:
 *   - S-672 / S-673 (KI-75): a start that meets a playback handoff under way is `ENGINE_BUSY`, retryable,
 *     `details.why: "handoff"` (arr_play.rs `handoff_busy`). It is not a plugin loading: the deck Play, the
 *     arrangement Play and the agents' tools say what it is and that the same call works in a moment.
 *   - `pluginChainLoadUnavailable {slotId, ownerId}` (live_chains.rs): a held playback issue with words.
 *   - `MODEL_LIMIT_EXCEEDED {kind: "goalsBytes"}` (goals.rs): the goal ledger's byte cap, a retryable refusal.
 *   - D-499: project_get_status carries the held playback issues an agent could not read before.
 * D-418: the legacy engine's refusals map exactly as before (ENGINE_BUSY_PLUGIN_LOADING keeps its words).
 * No engine, no DB, no real user data.
 */
import { afterEach, describe, expect, it } from '@jest/globals';

import { engineErrorResult } from '../../../audio-engine/engine-client-core';
import {
  ENGINE_BUSY_HANDOFF,
  HANDOFF_BUSY_REFUSED_MESSAGE,
  isEngineBusy,
  isHandoffBusy,
  isHandoffBusyDetails,
  START_WAITS,
} from '../../../audio-engine/engine-busy';
import { parseCoreSnapshot, type CoreDocument } from '../core-document';
import { coreDeckPlay, type CoreDeckDeps, type CoreDeckEngine } from '../core-deck-play';
import { coreIpcFailReply } from '../core-arrangement-ipc';
import { applyPlaybackNotice, PLAYBACK_NOTICE_KINDS } from '../core-playback-notices';
import { coreProjectStatus } from '../core-project-session';
import { setCurrentCoreProject } from '../core-project-state';
import { isGoalsBytesRefusal } from '../goals/core-goal-ledger';
import { coreFailureResult } from '../../tools/lib/core-tool-result';
import { calmStartRefusal } from '../../ipc-handlers/deck';
import { startWaitRemediation, playRefusalRemediation } from '../../tools/lib/play-takeover-remediation';
import { coreState } from './fixtures/core-s4-fake-core';
import { snapshot, IDS } from './fixtures/core-s3-transcripts';

/** The core's wire error for a play that met a handoff (codes.rs `RpcError::typed`: details nested under data.details). */
const HANDOFF_WIRE = {
  code: -32603,
  message: 'deck.play refused: a playback handoff is under way; retry',
  data: { errorCode: 'ENGINE_BUSY', details: { retryable: true, details: { why: 'handoff' } } },
};

const handoff = engineErrorResult<void>(HANDOFF_WIRE);

/** The legacy engine's StallPolicy refusal (unchanged by S-675). */
const PLUGIN_BUSY = { ok: false, error: 'Engine busy: a plugin is loading', errorCode: 'ENGINE_BUSY_PLUGIN_LOADING', retryable: true } as const;

function doc(): CoreDocument {
  const r = parseCoreSnapshot(snapshot({ seq: 3 }), 0);
  if (!r.ok) throw new Error(r.why);
  return r.value;
}

function deckDeps(over: Partial<CoreDeckEngine>, calls: string[]): CoreDeckDeps {
  const ok = { ok: true } as const;
  const engine: CoreDeckEngine = {
    activateScene: async (id) => (calls.push(`scene.activate ${id}`), ok),
    deckSetLoopBars: async () => ok,
    deckPlay: async (d) => (calls.push(`deck.play ${d}`), ok),
    deckStop: async (d) => (calls.push(`deck.stop ${d}`), ok),
    deckStopAll: async () => ok,
    transportPlay: async () => (calls.push('transport.play'), ok),
    transportStop: async () => ok,
    ...over,
  };
  const d = doc();
  return {
    engine: async () => engine,
    document: () => d,
    warn: () => undefined,
    deckB: { play: async () => ({ success: true, sceneId: null }), stop: async () => ({ success: true }) },
  };
}

afterEach(() => setCurrentCoreProject(null));

describe('S-675: ENGINE_BUSY {why: "handoff"} is a playback handoff, not a plugin loading', () => {
  it('the core\'s nested details are read; the flat shape too; nothing else matches', () => {
    expect(handoff).toMatchObject({ ok: false, errorCode: 'ENGINE_BUSY' });
    expect(isHandoffBusy(handoff)).toBe(true);
    expect(isHandoffBusyDetails({ why: 'handoff' })).toBe(true);
    expect(isHandoffBusyDetails({ retryable: true, details: { why: 'handoff' } })).toBe(true);
    expect(isHandoffBusyDetails({ retryable: true, reason: 'audioClassifying' })).toBe(false);
    expect(isHandoffBusyDetails(null)).toBe(false);
    expect(isHandoffBusy(PLUGIN_BUSY)).toBe(false);
    expect(isHandoffBusy({ ok: false, errorCode: 'RENDER_IN_PROGRESS', details: { why: 'handoff' } })).toBe(false);
    // Still an engine-busy refusal for the S-130 retry loops (stops are retried through it).
    expect(isEngineBusy(handoff)).toBe(true);
  });

  it('a core deck Play refused at deck.play: the handoff words and code, the transport never started', async () => {
    const calls: string[] = [];
    const r = await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deckDeps({ deckPlay: async (d) => (calls.push(`deck.play ${d}`), handoff) }, calls));
    expect(r).toEqual({ success: false, error: HANDOFF_BUSY_REFUSED_MESSAGE, code: ENGINE_BUSY_HANDOFF, sceneId: IDS.verse });
    expect(r.error).not.toMatch(/plugin/i);
    expect(calls).toEqual(['deck.play loop-a']);
  });

  it('a core deck Play refused at transport.play: the deck is stopped again, the handoff words', async () => {
    const calls: string[] = [];
    const r = await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deckDeps({ transportPlay: async () => (calls.push('transport.play'), handoff) }, calls));
    expect(r).toMatchObject({ success: false, error: HANDOFF_BUSY_REFUSED_MESSAGE, code: ENGINE_BUSY_HANDOFF });
    expect(calls).toEqual(['deck.play loop-a', 'transport.play', 'deck.stop loop-a']);
  });

  it('any other core refusal keeps the core\'s words and code', async () => {
    const calls: string[] = [];
    const other = engineErrorResult<void>({ code: -32603, message: 'deck.play refused: no device', data: { errorCode: 'ENGINE_BUSY', details: { retryable: true } } });
    const r = await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deckDeps({ deckPlay: async () => other }, calls));
    expect(r).toEqual({ success: false, error: 'deck.play refused: no device', code: 'ENGINE_BUSY', sceneId: IDS.verse });
  });

  it('the arrangement Play (core IPC): the handoff is a calm notice in plain words', () => {
    const f = { ok: false as const, errorCode: 'ENGINE_BUSY', error: HANDOFF_WIRE.message, retryable: true, details: handoff.details };
    expect(coreIpcFailReply(f)).toEqual({ ok: false, error: HANDOFF_WIRE.message, errorCode: ENGINE_BUSY_HANDOFF, userMessage: HANDOFF_BUSY_REFUSED_MESSAGE });
    const stems = { ok: false as const, errorCode: 'SAMPLES_PENDING', error: 'stems still loading', retryable: true };
    expect(coreIpcFailReply(stems)).toEqual({ ok: false, error: 'stems still loading', errorCode: 'SAMPLES_PENDING', userMessage: 'stems still loading' });
  });

  it('sounds that are still loading, in the engine\'s own answer: said so to the person and to an agent, never a plugin', async () => {
    const wire = {
      code: -32603,
      message: 'arrangement.play refused: sounds are still loading; retry in a moment',
      data: { errorCode: 'ENGINE_BUSY', details: { retryable: true, details: { why: 'loading' }, cause: 'soundsLoading' } },
    };
    const loading = engineErrorResult<void>(wire);
    const words = 'The sounds of this song are still loading. Try again in a moment.';
    const code = 'ENGINE_BUSY_SOUNDS_LOADING';
    const f = { ok: false as const, errorCode: 'ENGINE_BUSY', error: wire.message, retryable: true, details: loading.details };
    expect(coreIpcFailReply(f)).toEqual({ ok: false, error: wire.message, errorCode: code, userMessage: words });
    expect(calmStartRefusal(loading)).toEqual({ success: false, error: words, code });
    expect(await coreDeckPlay({ deckId: 'loop-a', contentId: IDS.verse }, deckDeps({ deckPlay: async () => loading }, []))).toMatchObject({ success: false, error: words, code });
    expect(playRefusalRemediation(code)).toMatchObject({ retryable: true, reason: expect.stringMatching(/sounds of this song were still loading/) });
    expect(coreFailureResult('arrangement_play', f)).toMatchObject({ error: 'sounds_still_loading', remediation: { retryable: true } });
    expect(isEngineBusy(loading)).toBe(true);
  });

  it('an engine that is not ready for another reason: said so, never a plugin and never the sounds', () => {
    const notReady = engineErrorResult<void>({ code: -32603, message: 'arrangement.play refused: the engine is not ready to play yet; retry', data: { errorCode: 'ENGINE_BUSY', details: { retryable: true, details: { why: 'notReady' } } } });
    expect(calmStartRefusal(notReady)).toEqual({ success: false, error: 'The song is not ready to play yet. Try again in a moment.', code: 'ENGINE_BUSY_NOT_READY' });
  });

  it('agents: the deck tools\' remediation says retry in a moment, never a plugin; the legacy-engine code keeps its words', () => {
    const r = playRefusalRemediation(ENGINE_BUSY_HANDOFF);
    expect(r).toEqual(startWaitRemediation(START_WAITS[0]));
    expect(r).toMatchObject({ retryable: true, reason: expect.stringMatching(/handed between the arrangement and the scenes/) });
    expect(r?.reason).not.toMatch(/plugin/i);
    expect(playRefusalRemediation('ENGINE_BUSY_PLUGIN_LOADING')?.reason).toMatch(/A plugin is loading/);
  });

  it('agents: a core write refused during a handoff maps to playback_handoff, retryable', () => {
    const out = coreFailureResult('arrangement_play', { ok: false, errorCode: 'ENGINE_BUSY', error: HANDOFF_WIRE.message, details: handoff.details, retryable: true });
    expect(out).toMatchObject({ success: false, error: 'playback_handoff', remediation: { category: 'concurrent_mutation_rejected', retryable: true } });
    const busy = coreFailureResult('x', { ok: false, errorCode: 'ENGINE_BUSY', error: 'busy', details: { retryable: true }, retryable: true });
    expect(busy.error).toBe('engine_busy');
  });
});

describe('S-675: pluginChainLoadUnavailable', () => {
  const SLOT = 'dddddddd-dddd-4ddd-8ddd-0000000000a1';
  const n = { kind: 'pluginChainLoadUnavailable', slotId: SLOT, ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1' };

  it('is a playback kind: held on its slot, told once, resolved by pluginResolved', () => {
    expect(PLAYBACK_NOTICE_KINDS.has('pluginChainLoadUnavailable')).toBe(true);
    const a = applyPlaybackNotice([], n, null);
    expect(a?.toast).toEqual({
      severity: 'warning',
      title: 'Plugin silent',
      message: "A plugin is silent: the engine could not start loading it (an internal error, not the plugin's). Its settings are kept; reopen the project to try again.",
      sticky: false,
    });
    expect(a?.issues.map((i) => i.key)).toEqual([`pluginChainLoadUnavailable:${SLOT}`]);
    expect(applyPlaybackNotice(a?.issues ?? [], n, null)?.toast).toBeNull();
    expect(applyPlaybackNotice(a?.issues ?? [], { kind: 'pluginResolved', slotId: SLOT, code: 'pluginChainLoadUnavailable' }, null)?.issues).toEqual([]);
    expect(applyPlaybackNotice(a?.issues ?? [], { kind: 'pluginResolved', slotId: SLOT }, null)?.issues).toEqual([]);
  });

  it('D-499: project_get_status carries the held playback issues in the UI\'s words', () => {
    const a = applyPlaybackNotice([], n, null);
    const status = coreProjectStatus(coreState({ playbackIssues: a?.issues ?? [] }));
    expect(status.playback).toEqual({
      summary: { ...a?.toast, sticky: false },
      issues: [{ kind: 'pluginChainLoadUnavailable', slotIds: [SLOT], banner: a?.toast }],
    });
    expect(coreProjectStatus(coreState()).playback).toEqual({ summary: null, issues: [] });
  });
});

describe('S-675: MODEL_LIMIT_EXCEEDED {kind: "goalsBytes"}', () => {
  const capped = { ok: false as const, errorCode: 'MODEL_LIMIT_EXCEEDED', error: 'The goal ledger holds at most 268435456 bytes', details: { kind: 'goalsBytes', limit: 268435456, bytes: 268435000 }, retryable: false };

  it('is recognised; other limits are not', () => {
    expect(isGoalsBytesRefusal(capped)).toBe(true);
    expect(isGoalsBytesRefusal({ errorCode: 'MODEL_LIMIT_EXCEEDED', details: { kind: 'streamsPerScene' } })).toBe(false);
    expect(isGoalsBytesRefusal({ errorCode: 'INVALID_PARAMS', details: { kind: 'goalsBytes' } })).toBe(false);
  });

  it('agents: the S-652 envelope, NOT retryable (the compaction can itself be refused at the cap): no retry loop', () => {
    const out = coreFailureResult('goal_create', capped);
    expect(out).toMatchObject({ success: false, error: 'model_limit_exceeded', remediation: { category: 'unsupported_value', retryable: false } });
    expect(out.remediation?.fix).toMatch(/only once a compaction has succeeded/);
    expect(out.remediation?.fix).toMatch(/Do not retry in a loop/);
  });
});
