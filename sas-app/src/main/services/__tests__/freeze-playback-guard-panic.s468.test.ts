/**
 * S-468 (L5 S0, R10): the freeze pre-flight's stopper awaited transportStop and midiPanic inside a try/catch
 * and dropped both replies (a refusal is {ok:false}, never a throw). Now each is read and logged.
 * Harness copied from freeze-playback-guard.test.ts.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import type { DeckId } from '../../../shared/types/deck.types';

const mockGetState = jest.fn<(deckId: DeckId) => string>();
const mockForceIdle = jest.fn<(deckId: DeckId) => void>();
jest.mock('../deck-operation-manager', () => ({
  getDeckOperationManager: () => ({
    getState: (deckId: DeckId) => mockGetState(deckId),
    forceIdle: (deckId: DeckId) => mockForceIdle(deckId),
  }),
}));

const mockDeckStates = jest.fn<() => Map<DeckId, { isPlaying: boolean }>>();
const mockStopAllDecks = jest.fn<() => Promise<{ success: boolean; error?: string }>>();
jest.mock('../playback-rule-engine', () => ({
  getPlaybackRuleEngine: () => ({
    getAllDeckStates: () => mockDeckStates(),
    stopAllDecks: () => mockStopAllDecks(),
  }),
}));

const mockTransportStop = jest.fn<() => Promise<{ ok: boolean; error?: string }>>();
const mockMidiPanic = jest.fn<() => Promise<{ ok: boolean; error?: string }>>();
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: () =>
    Promise.resolve({
      transportStop: () => mockTransportStop(),
      midiPanic: () => mockMidiPanic(),
    }),
}));

jest.mock('../../ipc-handlers/engine-access', () => ({ getEngineForTransport: jest.fn() }));
jest.mock('../domain-event-bus', () => ({ DomainEventBus: { getInstance: () => ({ emit: () => undefined }) } }));

import { createDefaultFreezePlaybackStopper } from '../freeze-playback-guard';

describe('S-468 R10: the freeze stopper reads transport.stop and midi.panic', () => {
  beforeEach(() => {
    mockStopAllDecks.mockResolvedValue({ success: true });
    mockTransportStop.mockResolvedValue({ ok: true });
    mockMidiPanic.mockResolvedValue({ ok: true });
  });

  it('logs a refused panic and a refused transport stop instead of dropping them; the stop still completes', async () => {
    mockTransportStop.mockResolvedValue({ ok: false, error: 'busy' });
    mockMidiPanic.mockResolvedValue({ ok: false, error: 'Method not found' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(createDefaultFreezePlaybackStopper().stopAll()).resolves.toBeUndefined();

    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('midi.panic failed') && l.includes('Method not found'))).toBe(true);
    expect(lines.some((l) => l.includes('transport stop failed') && l.includes('busy'))).toBe(true);
    warn.mockRestore();
  });

  it('a clean stop logs nothing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await createDefaultFreezePlaybackStopper().stopAll();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
