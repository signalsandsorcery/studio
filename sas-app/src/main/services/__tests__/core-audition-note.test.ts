/**
 * @jest-environment node
 *
 * A drawn note on a project of the engine core: the panel's `auditionNote` is one `track.auditionNote` on the engine
 * with the track's own sound. It writes nothing, and no refusal of it reaches the panel that drew the note.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { CORE_HOSTING_WIRE_METHODS } from '../../../audio-engine/engine-mixins/plugin';
import { dispatchCoreHostMethod } from '../core-host-methods';
import { _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeHostingCore } from './fixtures/core-hosting-fake';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the shared engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

const DRUM = 'sas-bass';
let fake: FakeHostingCore;
let reply: BridgeResult<unknown>;
let calls: Array<[string, Record<string, unknown>]>;
let warn: ReturnType<typeof jest.spyOn>;

const audition = (pluginId: string, ...args: unknown[]): Promise<unknown> =>
  dispatchCoreHostMethod({ pluginId, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, 'auditionNote', args) as Promise<unknown>;

beforeEach(() => {
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  fake = new FakeHostingCore();
  installFakeCore(fake);
  reply = { ok: true, data: { success: true, sounds: true } };
  calls = [];
  _setCoreHostingEngineForTests(async () => ({
    coreHostingCall: async (method, params) => {
      calls.push([method, params]);
      return reply;
    },
  }));
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  jest.restoreAllMocks();
});

describe('auditionNote', () => {
  it('plays the note once on the engine, as it was drawn, and writes nothing', async () => {
    await audition(DRUM, IDS.drums, 38, 90, 300);
    expect(calls).toEqual([['track.auditionNote', { trackId: IDS.drums, pitch: 38, velocity: 90, durationMs: 300 }]]);
    expect(fake.submits()).toEqual([]);
    expect(CORE_HOSTING_WIRE_METHODS.has('track.auditionNote')).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses a track that is not the panel’s, before the engine hears of it', async () => {
    await expect(audition('sas-synth', IDS.drums, 38, 90, 300)).rejects.toMatchObject({ code: 'NOT_OWNED' });
    expect(calls).toEqual([]);
  });

  it('never fails the edit: a refusal and a lost engine are a line in the log', async () => {
    reply = { ok: false, errorCode: 'ENGINE_BUSY', error: 'busy' };
    await expect(audition(DRUM, IDS.drums, 38, 90, 300)).resolves.toBeUndefined();
    _setCoreHostingEngineForTests(async () => {
      throw new Error('gone');
    });
    await expect(audition(DRUM, IDS.drums, 38, 90, 300)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('says once that an older engine cannot play it', async () => {
    reply = { ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'unknown method' };
    await audition(DRUM, IDS.drums, 38, 90, 300);
    await audition(DRUM, IDS.drums, 39, 90, 300);
    expect(calls).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
