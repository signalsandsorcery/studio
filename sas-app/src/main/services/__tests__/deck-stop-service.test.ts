/**
 * @jest-environment node
 *
 * S-192 #1 (sas-docs, 10-02): an agent's deck_stop did only engine.deckStop — the rule engine still
 * thought the deck played, the scene stayed unmuted, no MIDI panic, and the composition transport
 * ran on (so a frozen plugin could never wake: S-164 waits for that transport). Now the UI's Stop
 * and the tools share ONE stop (deck-stop-service): tool = button. Guards:
 *   - the deck:stop / deck:stopAll IPC handlers and the deck_stop / deck_stop_all tools send the
 *     engine the IDENTICAL call sequence (only the domain event's provenance differs);
 *   - loop-a: deck clock, scene muted, transport stopped when no deck still plays, MIDI panic;
 *   - D-674: Deck B (loop-b) is retired — its stop is refused (DECK_B_RETIRED) before any engine
 *     call, and stop-all is loop-a's Stop;
 *   - dsl_stop is the composition's Stop + the transport, as it promises.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type Call = [string, ...unknown[]];
let calls: Call[];
let decksPlaying: string[];
const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, ...(data !== undefined ? { data } : {}) });
const engine = new Proxy(
  {},
  {
    // Not a thenable (`await getSharedEngine()` would wait on `then` forever), no symbols.
    get: (_t, prop: string | symbol) => (typeof prop !== 'string' || prop === 'then' ? undefined : async (...args: unknown[]) => {
      calls.push([prop, ...args]);
      if (prop === 'deckList') return ok({ decks: ['loop-a', 'loop-b'].map((id) => ({ id, state: { isPlaying: decksPlaying.includes(id) }, trackIds: [] })) });
      if (prop === 'performanceDeckStopAndReset') return ok({ success: true });
      return ok();
    }),
  }
);
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: async () => engine }));

const handlers = new Map<string, (...args: unknown[]) => unknown>();
jest.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn), removeHandler: () => undefined },
  app: { getPath: () => '/mock', getVersion: () => '0.0.0', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}));

jest.mock('electron-store', () => ({
  __esModule: true,
  default: class {
    get(): undefined {
      return undefined;
    }
    set(): void {}
  },
}));

const ruleCalls: Call[] = [];
jest.mock('../playback-rule-engine', () => ({
  getPlaybackRuleEngine: () => ({
    syncPlayingState: (...a: unknown[]) => ruleCalls.push(['syncPlayingState', ...a]),
    getActiveContent: () => ({ contentId: 'scene-1', type: 'scene' }),
  }),
}));
const idle: string[] = [];
jest.mock('../deck-operation-manager', () => ({ getDeckOperationManager: () => ({ forceIdle: (d: string) => idle.push(d) }) }));
const events: Array<{ type: string; payload: unknown; provenance?: string }> = [];
jest.mock('../domain-event-bus', () => ({
  DomainEventBus: { getInstance: () => ({ emit: (e: { type: string; payload: unknown; provenance?: string }) => events.push(e) }) },
}));
jest.mock('../metrics-logger', () => ({ logMetricsEvent: () => undefined }));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: () => ({ id: 'p1', name: 'P', activeSceneId: 'scene-1' }) },
  getProjectBindingService: () => ({ getCurrentProject: () => ({ id: 'p1', name: 'P', activeSceneId: 'scene-1' }) }),
}));

import { registerDeckHandlers } from '../../ipc-handlers/deck';
import { deck_stop, deck_stop_all } from '../../tools/deck-operations';
import { dsl_stop } from '../../tools/transport-controls';

beforeEach(() => {
  calls = [];
  decksPlaying = [];
  ruleCalls.length = 0;
  idle.length = 0;
  events.length = 0;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  if (handlers.size === 0) registerDeckHandlers();
});

const names = (): string[] => calls.map((c) => c[0]);
async function viaButton(channel: string, arg?: unknown): Promise<{ calls: Call[]; rule: Call[]; idle: string[]; provenance: (string | undefined)[] }> {
  calls = [];
  ruleCalls.length = 0;
  idle.length = 0;
  events.length = 0;
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  await fn({}, arg);
  return { calls: [...calls], rule: [...ruleCalls], idle: [...idle], provenance: events.map((e) => e.provenance) };
}
async function viaTool(run: () => Promise<unknown>): Promise<{ calls: Call[]; rule: Call[]; idle: string[]; provenance: (string | undefined)[] }> {
  calls = [];
  ruleCalls.length = 0;
  idle.length = 0;
  events.length = 0;
  await run();
  return { calls: [...calls], rule: [...ruleCalls], idle: [...idle], provenance: events.map((e) => e.provenance) };
}

describe('S-192: tool = button (the same engine calls, the same state sync)', () => {
  it.each(['deck:stop', 'deck:stopAll'])('preserves a superseded core result without emitting %s', async channel => {
    const { installFakeCore, uninstallFakeCore } = await import('./fixtures/core-s4-fake-core');
    const core = await import('../core-deck-play');
    installFakeCore();
    const refusal = { success: false, code: 'DECK_REQUEST_SUPERSEDED', error: 'Deck request superseded' };
    const stop = jest.spyOn(core, 'coreDeckStop').mockResolvedValueOnce(refusal);
    try {
      const fn = handlers.get(channel);
      if (!fn) throw new Error('missing stop handler');
      expect(await fn({}, { deckId: 'loop-a' })).toEqual(refusal);
      expect(stop).toHaveBeenCalledWith('loop-a');
      expect(events).toEqual([]);
    } finally {
      stop.mockRestore();
      uninstallFakeCore();
    }
  });

  it('deck_stop loop-a ≡ the UI\'s Stop', async () => {
    const button = await viaButton('deck:stop', { deckId: 'loop-a' });
    const tool = await viaTool(() => deck_stop.handler({ deckId: 'loop-a' }));
    expect(tool.calls).toEqual(button.calls);
    expect(tool.rule).toEqual(button.rule);
    expect(tool.idle).toEqual(button.idle);
    expect(button.provenance).toEqual(['user']);
    expect(tool.provenance).toEqual(['agent']);
  });

  it('D-674: deck_stop loop-b ≡ the UI\'s Stop: both refused with DECK_B_RETIRED, nothing sent', async () => {
    const fn = handlers.get('deck:stop');
    if (!fn) throw new Error('no handler for deck:stop');
    calls = [];
    events.length = 0;
    const reply = (await fn({}, { deckId: 'loop-b' })) as { success: boolean; code?: string };
    const tool = (await deck_stop.handler({ deckId: 'loop-b' })) as { success: boolean; error?: string };
    expect(reply).toMatchObject({ success: false, code: 'DECK_B_RETIRED' });
    expect(tool).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
    expect(calls).toEqual([]);
    expect(ruleCalls).toEqual([]);
    expect(events).toEqual([]);
  });

  it('deck_stop_all ≡ the UI\'s Stop All', async () => {
    const button = await viaButton('deck:stopAll');
    const tool = await viaTool(() => deck_stop_all.handler({}));
    expect(tool.calls).toEqual(button.calls);
    expect(tool.rule).toEqual(button.rule);
    expect(button.provenance).toEqual(['user']);
    expect(tool.provenance).toEqual(['agent']);
  });
});

describe('S-192: what each stop does', () => {
  it('loop-a: the deck, its scene muted, the transport (no deck still plays), MIDI panic, the rule engine idle', async () => {
    await deck_stop.handler({ deckId: 'loop-a' });
    expect(calls).toEqual(
      expect.arrayContaining([['deckStop', 'loop-a'], ['setSceneMute', 'scene-1', true], ['transportStop'], ['midiPanic']])
    );
    expect(ruleCalls).toContainEqual(['syncPlayingState', 'loop-a', false]);
    expect(idle).toEqual(['loop-a']);
  });

  it('loop-a while loop-b still plays: the transport is left alone (only loop-a stops)', async () => {
    decksPlaying = ['loop-b'];
    await deck_stop.handler({ deckId: 'loop-a' });
    expect(names()).toContain('deckStop');
    expect(names()).not.toContain('transportStop');
  });

  it('D-674: stop-all is loop-a\'s Stop (Deck B retired): deck, scene muted, transport, panic; no performance deck call', async () => {
    await viaButton('deck:stopAll');
    expect(names()).toEqual(expect.arrayContaining(['deckStop', 'setSceneMute', 'transportStop', 'midiPanic']));
    expect(names().filter((n) => n.startsWith('performanceDeck'))).toEqual([]);
    expect(ruleCalls).toEqual([['syncPlayingState', 'loop-a', false]]);
  });

  it('dsl_stop: the composition\'s Stop (rule engine, scene, panic) and then the transport, as promised', async () => {
    const r = (await dsl_stop.handler({})) as { success: boolean };
    expect(r.success).toBe(true);
    expect(names()).toEqual(expect.arrayContaining(['deckStop', 'setSceneMute', 'midiPanic']));
    expect(names()[names().length - 1]).toBe('transportStop');
    expect(ruleCalls).toContainEqual(['syncPlayingState', 'loop-a', false]);
    expect(events.map((e) => e.provenance)).toEqual(['agent']);
  });
});
