/**
 * S-238 item 4(i): what can sound right now — fed from the one engine-call path. The meters skip the
 * engine only when nothing can; every mistake must fall on the "can sound" side.
 */
import { EngineClientCore } from '../engine-client-core';
import {
  __resetSoundActivityForTesting,
  AUDIBLE_FLOOR_DB,
  canAnythingSound,
  liveSoundSources,
  noteObservedLevels,
  noteSoundCallAnswered,
  noteSoundCallSent,
  noteSoundEngineEvent,
  OBSERVED_HOLD_MS,
  QUIET_PROBE_MS,
  SOUND_TAIL_MS,
  takeQuietProbe,
} from '../sound-activity';

const T0 = 1_000_000;

beforeEach(() => __resetSoundActivityForTesting());

describe('sound activity', () => {
  it('nothing has started: nothing can sound', () => {
    expect(canAnythingSound(T0)).toBe(false);
  });

  it('a start counts when SENT; its stop only when ANSWERED ok, then a tail', () => {
    noteSoundCallSent('deck.play', { deckId: 'loop-a' }, T0);
    expect(liveSoundSources()).toEqual(['deck:loop-a']);
    noteSoundCallAnswered('deck.stop', { deckId: 'loop-a' }, false, T0 + 10); // the stop failed
    expect(canAnythingSound(T0 + 60_000)).toBe(true);
    noteSoundCallAnswered('deck.stop', { deckId: 'loop-a' }, true, T0 + 100);
    expect(liveSoundSources()).toEqual([]);
    expect(canAnythingSound(T0 + 100 + SOUND_TAIL_MS - 1)).toBe(true); // a quantized stop / reverb rings on
    expect(canAnythingSound(T0 + 100 + SOUND_TAIL_MS)).toBe(false);
  });

  it('a stop ends only its own source (stopAll: every deck, never the preview or the recorder)', () => {
    noteSoundCallSent('deck.play', { deckId: 'loop-a' }, T0);
    noteSoundCallSent('clipLauncher.launchScene', { sceneId: 's', deckId: 'loop-a' }, T0);
    noteSoundCallSent('performanceDeck.play', {}, T0);
    noteSoundCallSent('preview.play', {}, T0);
    noteSoundCallSent('audio.startInputMonitoring', {}, T0);
    noteSoundCallSent('arrangement.play', {}, T0);
    noteSoundCallAnswered('deck.stop', { deckId: 'loop-b' }, true, T0);
    expect(liveSoundSources()).toContain('deck:loop-a');
    noteSoundCallAnswered('deck.stopAll', {}, true, T0);
    noteSoundCallAnswered('clipLauncher.stopAll', {}, true, T0);
    noteSoundCallAnswered('performanceDeck.stopAndReset', {}, true, T0);
    expect(liveSoundSources()).toEqual(['arrangement', 'input-monitoring', 'preview']);
    noteSoundCallAnswered('preview.stopAndReset', {}, true, T0);
    noteSoundCallAnswered('audio.stopInputMonitoring', {}, true, T0);
    noteSoundCallAnswered('arrangement.stop', {}, true, T0);
    expect(liveSoundSources()).toEqual([]);
  });

  it('an open instrument window can sound (its own keyboard) until it closes — by RPC, close-all or the window\'s own close button', () => {
    noteSoundCallSent('plugin.showEditor', { trackId: '101', pluginIndex: 0 }, T0);
    noteSoundCallSent('plugin.showEditor', { trackId: '102', pluginIndex: 1 }, T0);
    noteSoundEngineEvent('pluginEditorClosed', { trackId: '101', pluginIndex: 0 }, T0);
    expect(liveSoundSources()).toEqual(['editor:102:1']);
    noteSoundCallAnswered('plugin.closeAllEditors', {}, true, T0);
    expect(liveSoundSources()).toEqual([]);
  });

  it('the test tone (no stop of its own) holds for a while', () => {
    noteSoundCallSent('audio.testTone', { frequency: 440, level: 0.5 }, T0);
    expect(canAnythingSound(T0 + 20_000)).toBe(true);
    expect(canAnythingSound(T0 + 40_000)).toBe(false);
  });

  it('a drawn note is heard, and its meter read, though nothing says when it ends', () => {
    noteSoundCallSent('track.auditionNote', { trackId: 't', pitch: 60, velocity: 100, durationMs: 250 }, T0);
    expect(canAnythingSound(T0 + SOUND_TAIL_MS - 1)).toBe(true);
    expect(canAnythingSound(T0 + SOUND_TAIL_MS)).toBe(false);
  });

  it('the safety net: one real read a second across every caller; a level above the floor wakes the meters', () => {
    expect(takeQuietProbe(T0)).toBe(true);
    expect(takeQuietProbe(T0 + 1)).toBe(false); // another panel, same second
    expect(takeQuietProbe(T0 + QUIET_PROBE_MS)).toBe(true);
    noteObservedLevels([{ peakDb: -120 }, { peakDb: AUDIBLE_FLOOR_DB }], T0);
    expect(canAnythingSound(T0)).toBe(false); // floor-level noise is not sound
    noteObservedLevels([{ peakDb: -120 }, { peakDb: -12 }], T0);
    expect(canAnythingSound(T0 + OBSERVED_HOLD_MS - 1)).toBe(true);
    expect(canAnythingSound(T0 + OBSERVED_HOLD_MS)).toBe(false);
  });

  it('wired into the ONE engine-call path: a start when sent, a stop when answered without an error', async () => {
    const eng = new EngineClientCore();
    const replies: Record<string, unknown> = {};
    const raw = eng as unknown as {
      sendRequestUnmarked: (method: string) => Promise<unknown>;
      sendRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    };
    raw.sendRequestUnmarked = async (method: string): Promise<unknown> =>
      replies[method] ?? { jsonrpc: '2.0', id: 1, result: { success: true } };

    await raw.sendRequest('deck.play', { deckId: 'loop-a' });
    expect(liveSoundSources()).toEqual(['deck:loop-a']);
    replies['deck.stop'] = { jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'engine busy' } };
    await raw.sendRequest('deck.stop', { deckId: 'loop-a' });
    expect(liveSoundSources()).toEqual(['deck:loop-a']); // an error reply stopped nothing
    delete replies['deck.stop'];
    await raw.sendRequest('deck.stop', { deckId: 'loop-a' });
    expect(liveSoundSources()).toEqual([]);
  });
});
