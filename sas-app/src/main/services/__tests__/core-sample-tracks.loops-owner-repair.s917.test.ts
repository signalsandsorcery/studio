/**
 * @jest-environment node
 *
 * S-917 (Steve: "the loops are not displayed in any loop panel for brostep"): a migrated loop track carries no
 * `app.owner`, so the core Loops panel's getPluginSampleTracks (which lists only its own tracks) shows none. The
 * migration repair's `loops-owner` check, applied through the app's own write path, makes the REAL handler list it
 * again; a second plan proposes nothing. The fake core of S-577 (fixtures/core-sample-fake.ts); no socket, no DB.
 */

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../plugin-scan-cache', () => ({
  pluginScanCache: {
    getInstrumentByPluginId: jest.fn(async () => undefined),
    getInstrumentByName: jest.fn(async () => undefined),
    getByClassId: jest.fn(async () => undefined),
    getInstrumentPluginIdSet: jest.fn(async () => new Set()),
    getFxPluginIdSet: jest.fn(async () => new Set()),
    getFxByPluginId: jest.fn(async () => undefined),
  },
}));
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dispatchCoreHostMethod, type CoreHostCall } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { _setCoreSampleLibraryForTests, type CoreSampleLibrary } from '../core-sample-tracks';
import { FakeSampleCore } from './fixtures/core-sample-fake';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreTrack } from '../core-document';
import { IntentLog } from '../intent-log';
import { submitCoreIntents } from '../core-write-context';
import { metaPatchIntent, META_REGISTRY } from '../core-meta';
import { CORE_FREEZE_CLIPS_META_KEY } from '../core-track-freeze';
import { FREEZE_CLIPS_META_KEY, planMigrationRepair, type RepairInput } from '../migration-repair/checks';
import { LOOPS_PLUGIN_ID } from '../loops-plugin-id';
import type { PluginSampleTrackInfo, PluginTrackHandle } from '../../../shared/types/plugin-sdk.types';
import type { DbSample } from '../../../shared/types/sample-library.types';

let fake: FakeSampleCore;
let dir: string;
let loopPath: string;
const samples = new Map<string, DbSample>();
const lib: CoreSampleLibrary = {
  getSampleById: (id: string) => samples.get(id) ?? null,
  getSampleByFilePath: (p: string) => [...samples.values()].find((s) => s.filePath === p) ?? null,
};

async function run(pluginId: string, method: string, args: unknown[]): Promise<unknown> {
  const call: CoreHostCall = { pluginId, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID };
  const p = dispatchCoreHostMethod(call, method, args);
  if (p === null) throw new Error(`${method} is not routed`);
  return p;
}

/** The live document as the repair reads it (the fake's loop clips hold no notes). */
function liveInput(): RepairInput {
  const doc = activeCoreDocument()?.doc;
  if (!doc) throw new Error('no document');
  return { project: doc.project, notesOf: () => 0 };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 's917-'));
  loopPath = path.join(dir, 'drum-loop.wav');
  fs.writeFileSync(loopPath, 'RIFF');
  samples.clear();
  samples.set('smp-loop', { id: 'smp-loop', filename: 'drum-loop.wav', filePath: loopPath, bpm: 150 } as DbSample);
  fake = new FakeSampleCore();
  installFakeCore(fake);
  _setCoreHostingEngineForTests(async () => fake);
  _setCoreSampleLibraryForTests(lib);
  _resetCoreHostingForTests();
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  _setCoreSampleLibraryForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('S-917: the loops-owner repair makes a migrated loop show in the Loops panel again', () => {
  it('the freeze-clips key is the one core-track-freeze writes', () => {
    expect(FREEZE_CLIPS_META_KEY).toBe(CORE_FREEZE_CLIPS_META_KEY);
  });

  it('unowned (as the converter carried it): not listed; repaired in one write: listed; a second plan is empty', async () => {
    const h = (await run(LOOPS_PLUGIN_ID, 'createSampleTrack', ['smp-loop', { name: 'drum-loop.wav' }])) as PluginTrackHandle;
    // the album's shape: no owner and no app.sample (stage A wrote neither), the audio clip kept
    const strip = metaPatchIntent({ kind: 'track', id: h.id }, {}, [META_REGISTRY.track.owner, META_REGISTRY.track.sample]);
    if (!strip.ok) throw new Error(strip.error);
    expect((await submitCoreIntents([strip.intent])).ok).toBe(true);
    expect(await run(LOOPS_PLUGIN_ID, 'getPluginSampleTracks', [])).toEqual([]);

    const plan = planMigrationRepair(liveInput(), ['loops-owner']);
    expect(plan.changes.map((c) => c.trackId)).toEqual([h.id]);
    expect((await submitCoreIntents(plan.changes.map((c) => c.intent))).ok).toBe(true);

    const list = (await run(LOOPS_PLUGIN_ID, 'getPluginSampleTracks', [])) as PluginSampleTrackInfo[];
    expect(list.map((x) => [x.track.id, x.sample.filename])).toEqual([[h.id, 'drum-loop.wav']]);
    const track = findCoreTrack((activeCoreDocument()?.doc as NonNullable<ReturnType<typeof activeCoreDocument>>['doc']).project, h.id)?.track;
    expect(track?.meta[META_REGISTRY.track.owner]).toBe(LOOPS_PLUGIN_ID);
    expect(track?.audioClips.length).toBe(1);
    expect(planMigrationRepair(liveInput(), ['loops-owner']).changes).toEqual([]);
  });
});
