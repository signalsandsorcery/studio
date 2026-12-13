/**
 * @jest-environment node
 *
 * S-468 (L5 S0, R10): deck stop / stop-all called midiPanic inside a try/catch that never fires (a JSON-RPC
 * refusal is a returned {ok:false}, not a throw), so a refused panic left notes hanging behind a calm
 * "Stopped". Now the reply is read and logged, and the stop result carries a "notes may hang" warning.
 * The Stop itself still succeeds. Harness copied from deck-stop-service.test.ts.
 */
import { describe, it, expect, beforeEach, jest } from '@jest/globals';

type Call = [string, ...unknown[]];
let calls: Call[];
let decksPlaying: string[];
let panicReply: unknown;
const ok = (data?: unknown): { ok: true; data?: unknown } => ({ ok: true, ...(data !== undefined ? { data } : {}) });
const engine = new Proxy(
  {},
  {
    // Not a thenable (`await getSharedEngine()` would wait on `then` forever), no symbols.
    get: (_t, prop: string | symbol) => (typeof prop !== 'string' || prop === 'then' ? undefined : async (...args: unknown[]) => {
      calls.push([prop, ...args]);
      if (prop === 'deckList') return ok({ decks: ['loop-a', 'loop-b'].map((id) => ({ id, state: { isPlaying: decksPlaying.includes(id) }, trackIds: [] })) });
      if (prop === 'performanceDeckStopAndReset') return ok({ success: true });
      if (prop === 'midiPanic') return panicReply;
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

import { stopDeck, stopAllDecks } from '../deck-stop-service';
import { deck_stop, deck_stop_all } from '../../tools/deck-operations';

const PANIC_FAIL = { ok: false, error: 'Method not found: midi.panic', errorCode: 'METHOD_NOT_FOUND' };

beforeEach(() => {
  calls = [];
  decksPlaying = [];
  panicReply = ok({ success: true, pluginsReset: 2 });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('S-468 R10: the Stop reads the midi.panic reply', () => {
  // D-674: a loop-b stop is refused before any engine call (deck-stop-service.test.ts)
  it.each([['loop-a']])('%s: a refused panic still stops, and says notes may hang', async (deckId) => {
    panicReply = PANIC_FAIL;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const res = await stopDeck(deckId, 'user');

    expect(res.success).toBe(true);
    expect(res.warning).toMatch(/notes may hang/);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('midi.panic'))).toBe(true);
  });

  it('stop-all: a refused panic still stops, and says notes may hang', async () => {
    panicReply = PANIC_FAIL;
    const res = await stopAllDecks('user');
    expect(res.success).toBe(true);
    expect(res.warning).toMatch(/notes may hang/);
  });

  it('a {success:false} panic reply counts as refused', async () => {
    panicReply = ok({ success: false, pluginsReset: 0 });
    expect((await stopAllDecks('user')).warning).toMatch(/notes may hang/);
  });

  it('a clean panic adds no warning', async () => {
    expect((await stopDeck('loop-a', 'user')).warning).toBeUndefined();
    expect((await stopAllDecks('user')).warning).toBeUndefined();
  });

  it('the deck_stop / deck_stop_all tools pass the warning to the agent', async () => {
    panicReply = PANIC_FAIL;
    const one = await deck_stop.handler({ deckId: 'loop-a' });
    const all = await deck_stop_all.handler({});
    expect(one.success).toBe(true);
    expect(one.message).toMatch(/notes may hang/);
    expect(all.success).toBe(true);
    expect(all.message).toMatch(/notes may hang/);
  });
});
