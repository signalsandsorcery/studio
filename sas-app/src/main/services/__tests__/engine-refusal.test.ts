/**
 * @jest-environment node
 *
 * What the engine refused for. The first list holds the sentences of engines that do not name the cause: when a released
 * one says something else for a cause the app acts on, its line here changes with it.
 */
import { describe, expect, it } from '@jest/globals';
import { EngineClient } from '../../../audio-engine/engine-client';
import { coreAltFailureRemediation } from '../core-alt-rotation';
import { coreParamFailure } from '../core-plugin-params';
import { engineCause, type EngineCause } from '../engine-refusal';

const refused = (error: string, errorCode?: string, details?: unknown) => ({ ok: false as const, error, ...(errorCode ? { errorCode } : {}), ...(details ? { details } : {}) });

describe('why the engine refused', () => {
  it.each<[string, string | undefined, EngineCause | null]>([
    ['Track not found: 41', 'INTERNAL_ERROR', 'trackNotFound'], ['Track not found: 41', undefined, 'trackNotFound'],
    ['Track not found: 41', 'NOT_FOUND', 'trackNotFound'], ['gone', 'TRACK_NOT_FOUND', 'trackNotFound'],
    ['Scene not found: 7', 'INTERNAL_ERROR', 'sceneNotFound'], ['Deck not found: left', 'INTERNAL_ERROR', 'deckNotFound'],
    ['Plugin not found: 3', 'INTERNAL_ERROR', 'pluginNotFound'], ['Failed to set parameter', 'INTERNAL_ERROR', 'parameterNotTaken'],
    ['altGroups.getState: playback is not running', 'INTERNAL_ERROR', 'playbackNotRunning'], ['sceneId is required', 'INTERNAL_ERROR', 'missingParameter'],
    ['No audio output device available', 'INTERNAL_ERROR', 'noOutputDevice'],
    ['Track not found: 41', 'ENGINE_BUSY', null], ['Something else', 'INTERNAL_ERROR', null],
  ])('an engine without a named cause says "%s" (%s)', (error, code, cause) => {
    expect(engineCause(refused(error, code))).toBe(cause);
  });

  it('a named cause is believed, whatever the words are; one nobody knows is none', () => {
    expect(engineCause(refused('Scene not found', 'INTERNAL_ERROR', { cause: 'trackNotFound' }))).toBe('trackNotFound');
    expect(engineCause(refused('Track not found', 'INTERNAL_ERROR', { cause: 'moonNotFound' }))).toBeNull();
    expect(engineCause({ ok: true, details: { cause: 'trackNotFound' } })).toBeNull();
  });

  it('those that act on it take the cause with other words', () => {
    const why = (cause: string) => refused('No.', 'INTERNAL_ERROR', { cause });
    expect(coreAltFailureRemediation(why('playbackNotRunning'))).toMatchObject({ category: 'engine_feature_unavailable', retryable: false });
    expect(coreAltFailureRemediation(why('missingParameter'))).toMatchObject({ category: 'validation_failed', retryable: false });
    for (const cause of ['parameterNotTaken', 'parameterNotFound', 'pluginNotFound']) expect(coreParamFailure(why(cause))).toEqual({ kind: 'refused', error: 'No.', retryable: false });
    expect(coreParamFailure(why('trackNotFound'))).toMatchObject({ kind: 'engine', retryable: true });
  });

  it('a track that could not be deleted keeps the reason', async () => {
    const deleted = async (answer: object) => {
      const engine = new EngineClient();
      (engine as unknown as { sendRequest: () => Promise<unknown> }).sendRequest = async () => ({ jsonrpc: '2.0', id: 1, ...answer });
      return engine.deleteTrack('41');
    };
    expect(engineCause(await deleted({ result: { success: false } }))).toBe('trackNotFound');
    expect(engineCause(await deleted({ error: { code: -32603, message: 'No.', data: { errorCode: 'INTERNAL_ERROR', details: { cause: 'trackNotFound' } } } }))).toBe('trackNotFound');
    expect(await deleted({ result: { success: true } })).toEqual({ ok: true, data: true });
  });
});
