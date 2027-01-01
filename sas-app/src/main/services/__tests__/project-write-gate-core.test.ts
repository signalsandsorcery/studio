/**
 * @jest-environment node
 *
 * S-487 (L5 S4, doc 12 §4 "Writes outside the registry"): on a core project the IPC write gate refuses every
 * project-writing channel that is not core-aware before its handler runs, and a panel's project-writing host method
 * is refused (S5 routes them). With no core project open the gate is exactly the S-242 one (the legacy pin).
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import type { IpcMainInvokeEvent } from 'electron';
import {
  CORE_AWARE_IPC_CHANNELS,
  coreIpcRefusal,
  gateHostMethod,
  gateIpcListener,
  shouldGateIpcChannel,
} from '../project-write-gate';
import { setCurrentCoreProject } from '../core-project-state';
import { STORE_RECORDING_ENV } from '../store-recording-lab';
import { __resetProjectTransitionGuardForTesting, runExclusiveProjectTransition } from '../project-transition-guard';
import { StaleProjectWriteError } from '../project-write-gate';
import { coreState } from './fixtures/core-s4-fake-core';

const EVENT = {} as IpcMainInvokeEvent;

afterEach(() => {
  setCurrentCoreProject(null);
  __resetProjectTransitionGuardForTesting();
});

describe('the IPC write gate on core projects', () => {
  it('legacy pin: with no core project open, every gated channel runs its handler synchronously', () => {
    const handler = jest.fn((): string => 'ran');
    expect(gateIpcListener('ableton:exportScene', handler)(EVENT)).toBe('ran');
    expect(coreIpcRefusal('ableton:exportScene')).toBeNull();
  });

  it('refuses a DB-writing channel before its handler runs', async () => {
    setCurrentCoreProject(coreState());
    expect(shouldGateIpcChannel('reconcile:surface')).toBe(true);
    const handler = jest.fn((): string => 'ran');
    await expect(gateIpcListener('reconcile:surface', handler)(EVENT)).resolves.toEqual(
      expect.objectContaining({ success: false, errorCode: 'unsupported_in_core_project' })
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it('lets the core-aware channels through; a read-only document refuses their writes', async () => {
    setCurrentCoreProject(coreState());
    const refused = (): string[] => [...CORE_AWARE_IPC_CHANNELS].filter((ch) => coreIpcRefusal(ch) !== null);
    // Without recording nothing may listen to the input, so the recording delay is not measured either.
    expect(refused()).toEqual(['audioRouting:probeMicLatency']);
    const recording = process.env[STORE_RECORDING_ENV];
    process.env[STORE_RECORDING_ENV] = '1';
    try {
      expect(refused()).toEqual([]);
    } finally {
      process.env[STORE_RECORDING_ENV] = recording;
    }
    setCurrentCoreProject(coreState({ readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' }));
    expect(coreIpcRefusal('undo:undo')).toEqual(expect.objectContaining({ errorCode: 'read_only_project' }));
    // S-572: Save reaches its handler, which writes nothing on a read-only document and says why in words
    expect(coreIpcRefusal('project:save')).toBeNull();
    expect(coreIpcRefusal('project-binding:save-tempo')).toEqual(expect.objectContaining({ errorCode: 'read_only_project' }));
    expect(coreIpcRefusal('project:saveAs')).toBeNull(); // leaving with a copy stays possible
    expect(coreIpcRefusal('binding:newProject')).toBeNull();
  });

  it('the exports to Ableton Live reach their handlers, also on a read-only document: they write no project', () => {
    for (const readOnly of [false, true]) {
      setCurrentCoreProject(coreState(readOnly ? { readOnly, mode: 'reader', readOnlyWhy: 'schemaNewer' } : {}));
      for (const channel of ['ableton:exportScene', 'ableton:exportProject', 'ableton:clearExports']) {
        expect({ channel, refusal: coreIpcRefusal(channel) }).toEqual({ channel, refusal: null });
      }
    }
  });

  it('S-656: the scene ❄ (freeze:scene, freeze and unfreeze) reaches its handler on a core project; not on a read-only one', async () => {
    setCurrentCoreProject(coreState());
    expect(shouldGateIpcChannel('freeze:scene')).toBe(true);
    expect(CORE_AWARE_IPC_CHANNELS.has('freeze:scene')).toBe(true);
    const handler = jest.fn((): string => 'ran');
    expect(gateIpcListener('freeze:scene', handler)(EVENT, { sceneId: 's', unfreeze: true })).toBe('ran');
    expect(handler).toHaveBeenCalledTimes(1);
    setCurrentCoreProject(coreState({ readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' }));
    expect(coreIpcRefusal('freeze:scene')).toEqual(expect.objectContaining({ errorCode: 'read_only_project' }));
  });

  it('S-497: refuses a panel\'s unsupported host method (writes and reads); routed and as-is methods pass', async () => {
    setCurrentCoreProject(coreState());
    await expect(gateHostMethod('sas-synth', 'startTrackRecording')).rejects.toMatchObject({ name: 'PluginError', code: 'NOT_IMPLEMENTED' });
    // #608: a stock folder pack's install runs on a core project (the service itself refuses a library pack)
    await expect(gateHostMethod('sas-synth', 'startSamplePackDownload')).resolves.toBe(false);
    // S-871 P3a: importSamples is routed (the import into the project)
    await expect(gateHostMethod('sas-synth', 'importSamples')).resolves.toBe(false);
    // plugin hosting is routed now (core-plugin-hosting.ts): the gate lets it through to its core handler
    await expect(gateHostMethod('sas-synth', 'loadSynthPlugin')).resolves.toBe(false);
    // S-578: getTrackFreezeState is routed now (core-track-freeze.ts); J8: readTrackOnsets too (core-track-onsets.ts);
    // the recording family is still refused
    await expect(gateHostMethod('sas-synth', 'getTrackFreezeState')).resolves.toBe(false);
    await expect(gateHostMethod('sas-synth', 'readTrackOnsets')).resolves.toBe(false);
    await expect(gateHostMethod('sas-synth', 'startTrackRecording')).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
    await expect(gateHostMethod('sas-drum', 'setSceneData')).resolves.toBe(false); // routed (S5: the S6 port)
    await expect(gateHostMethod('sas-drum', 'getSceneData')).resolves.toBe(false);
    await expect(gateHostMethod('sas-chat', 'executeAppTool')).resolves.toBe(false);
    setCurrentCoreProject(null);
    await expect(gateHostMethod('sas-synth', 'loadSynthPlugin')).resolves.toBe(false);
    await expect(gateHostMethod('sas-drum', 'setSceneData')).resolves.toBe(false);
  });

  it('B1: an IPC write that waited out a switch to a core project is refused, never run', async () => {
    let finish: () => void = () => undefined;
    const opening = runExclusiveProjectTransition('open-file', 't', () => new Promise<void>((r) => (finish = r)));
    const handler = jest.fn((): string => 'ran');
    const waiting = gateIpcListener('ableton:exportScene', handler)(EVENT) as Promise<unknown>;
    setCurrentCoreProject(coreState());
    finish();
    await opening;
    await expect(waiting).resolves.toEqual(expect.objectContaining({ success: false, error: 'PROJECT_CHANGED_WHILE_WAITING' }));
    expect(handler).not.toHaveBeenCalled();
  });

  it('B1: a host method that waited out a switch of kind throws, never runs', async () => {
    let finish: () => void = () => undefined;
    const opening = runExclusiveProjectTransition('open-file', 't', () => new Promise<void>((r) => (finish = r)));
    const waiting = gateHostMethod('sas-drum', 'setSceneData');
    setCurrentCoreProject(coreState());
    finish();
    await opening;
    await expect(waiting).rejects.toBeInstanceOf(StaleProjectWriteError);
  });
});
