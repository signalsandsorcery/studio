/**
 * An arrangement of three scenes on a fake engine that lets every scene ring through the whole song, with stand-ins for the
 * audio tool and for the account's service that makes transitions. The test file mocks the paths, electron, the thread and
 * the sign-in (jest.mock must stand in the file itself).
 */
import { jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { stereoWav } from '../../../../../shared/sasplay/song-bridge';
import type { MasterArgs } from '../../../../services/arranger/audio-tool-master';
import { stemSignal, writeFloatWavSync } from '../../../../services/arranger/__tests__/stempack-fixtures';
import { WavReader } from '../../../../services/arranger/wav-stream';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests, arrangementListing } from '../../../../services/core-arrangement-doc';
import { _setCoreTransportEngineForTests } from '../../../../services/core-arrangement-transport';
import { coreProjectId } from '../../../../../shared/types/project-ref';
import { coreScenes } from '../../../../services/core-document';
import { setCurrentCoreProject } from '../../../../services/core-project-state';
import { activeCoreDocument } from '../../../../services/core-document-runtime';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../../services/__tests__/fixtures/core-s4-fake-core';
import { everySceneOnce, FakeCoreTransport } from '../../../../services/__tests__/fixtures/core-s522-fake-transport';
import { coreSongTransitions } from '../../core-song-transitions';
import { _setCoreExportMasteringForTests, _setCoreStempackSourceForTests } from '../../core-transport-handlers';

export const ARRANGEMENT = '77777777-7777-4777-8777-777777777777';
export const TEMPO = 200;
export const BAR = 57_600;

export interface SongRig {
  dir: string;
  fake: FakeCoreTransport;
  /** What the engine was asked to render last. */
  outputs: { path: string; busKeys?: string[]; trackKeys?: string[]; exceptTrackKeys?: string[] }[];
  end(): void;
}

export function songRig(): SongRig {
  for (const say of ['log', 'warn'] as const) jest.spyOn(console, say).mockImplementation(() => undefined);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transitions-'));
  fs.mkdirSync(path.join(dir, 'out'));
  (coreSongTransitions as unknown as { projects: Map<string, unknown> }).projects.clear();
  installFakeCore(new FakeCore());
  (activeCoreDocument()?.doc.project as { tempo: number }).tempo = TEMPO;
  for (const { scene } of coreScenes(activeCoreDocument()!.doc.project)) Object.assign(scene, { meter: { num: 4, den: 4 } });
  _setCoreArrangementListingForTests(() => [arrangementListing(ARRANGEMENT)]);
  _setCoreArrangementClientForTests(everySceneOnce);
  const fake = new FakeCoreTransport(() => activeCoreDocument()?.doc ?? null);
  fake.arrangements.add(ARRANGEMENT);
  _setCoreTransportEngineForTests(fake);
  _setCoreStempackSourceForTests({ timeline: async ({ doc }) => ({ ok: true, data: { title: 'Song', bpm: doc.project.tempo, pickupBars: 0,
    sections: coreScenes(doc.project).map(({ scene }, i) => ({ instanceId: `i${i}`, label: scene.name, lengthBars: scene.lengthBars, meter: scene.meter, sceneId: scene.id })) } }) });
  const start = fake.arrangementRenderStart.bind(fake);
  jest.spyOn(fake, 'arrangementRenderStart').mockImplementation(async (params) => {
    rig.outputs = (params as { outputs: SongRig['outputs'] }).outputs;
    return start(params);
  });
  fake.onOutputWritten = (file): void => {
    // The mix has one sound, and each part its own, whether the mix is rendered beside them or not.
    const parts = rig.outputs.filter(({ busKeys = [], trackKeys = [] }) => busKeys.length + trackKeys.length > 0);
    const [frames, index] = [fake.lengthFrames(), 1 + parts.findIndex((output) => output.path === file)];
    writeFloatWavSync(file, Float32Array.from({ length: 2 * frames }, (_, i) => stemSignal(index, i >> 1, i % 2, 0.15)), 2, 48_000);
  };
  _setCoreExportMasteringForTests({
    tool: async () => ({ command: 'stand-in' }),
    // Half as loud.
    master: async (_tool: unknown, { input, output }: MasterArgs): Promise<never> => {
      const reader = new WavReader(input);
      writeFloatWavSync(output, reader.read(0, reader.info.frames).map((value) => value / 2), 2, reader.info.sampleRate);
      reader.close();
      return undefined as never;
    },
  });
  const rig: SongRig = { dir, fake, outputs: [], end: () => {
    fs.rmSync(dir, { recursive: true, force: true });
    _setCoreStempackSourceForTests(null);
    _setCoreExportMasteringForTests(null);
    _setCoreTransportEngineForTests(null);
    _setCoreArrangementListingForTests(null);
    _setCoreArrangementClientForTests(null);
    uninstallFakeCore();
    jest.restoreAllMocks();
  } };
  return rig;
}

/** The open project is in another folder now, or has another id in its package. */
export function openAs(patch: { folder?: string; uuid?: string }): void {
  const { state, store } = activeCoreDocument()!;
  const path = patch.folder ?? state.path;
  setCurrentCoreProject({ ...state, path, id: coreProjectId(path), uuid: patch.uuid ?? state.uuid });
  store.movedTo(coreProjectId(path));
}

/** The service's part that makes transitions. */
export function transitionService(): (body: unknown) => Response {
  let used = 0;
  return (body) => {
    const words = Buffer.from(body as Uint8Array).toString('latin1');
    const end = words.lastIndexOf('\r\n--');
    const { gapFrames } = JSON.parse(words.slice(words.lastIndexOf('\r\n\r\n', end) + 4, end)) as { gapFrames: [number, number] };
    const [first, last] = [gapFrames[0] - BAR, gapFrames[1] + BAR];
    used += 1;
    const side = Int16Array.from({ length: last - first }, (_, i) => Math.round(5000 * Math.sin((i * used) / 40)));
    return Response.json({ audio_content: Buffer.from(stereoWav([side, side])).toString('base64'), clip_frames: [first, last], model: 'stand-in', prompt_used: 'one',
      result_sha256: 'a'.repeat(64), audio_usage_info: { daily_transitions_used: used, daily_transition_limit: 30 } });
  };
}
