/**
 * @jest-environment node
 *
 * The safety limiter of a project of the engine core is the track's own compressor: one that is there already is used
 * again, whichever word the engine has for its built-in effects, and never gets a second one beside it.
 */
import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { dispatchCoreHostMethod } from '../core-host-methods';
import { _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeHostingCore } from './fixtures/core-hosting-fake';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => { throw new Error('the shared engine was called'); }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

/** The fake engine, with one more effect at the end of a track's chain. */
class WithEffect extends FakeHostingCore {
  add(trackId: string, slot: object): number { return (this.track(trackId)!.track.chain as object[]).push(slot) - 1; }
}

const names = ['Threshold', 'Ratio', 'Attack', 'Release'];
let calls: Array<[string, Record<string, unknown>]>;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  calls = [];
  _setCoreHostingEngineForTests(async () => ({
    coreHostingCall: async (method, params) => {
      calls.push([method, params]);
      return { ok: true, data: method === 'plugin.listParameters' ? names.map((name, index) => ({ name, index })) : { success: true } };
    },
  }));
});
afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  jest.restoreAllMocks();
});

it.each(['builtin', 'tracktion'])('uses the compressor that is on the track ("%s"), and adds none', async (type) => {
  const fake = new WithEffect();
  const pluginIndex = fake.add(IDS.drums, { type, id: 'dddddddd-dddd-4ddd-8ddd-0000000000f1', enabled: true, builtin: 'compressor' });
  installFakeCore(fake);
  await dispatchCoreHostMethod({ pluginId: 'sas-bass', activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID }, 'applyManagedFxPreset', [IDS.drums, 'safety-limiter']);
  expect(calls.map(([method]) => method)).toEqual(['plugin.listParameters', ...names.map(() => 'plugin.setParameter')]);
  for (const [, params] of calls) expect(params).toMatchObject({ trackId: IDS.drums, pluginIndex });
});
