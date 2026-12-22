/**
 * @jest-environment node
 *
 * S-600 (app gaps on projects made with the new engine):
 *   (b) deck:setBPM and the deck_set_bpm / deck_set_loop_bars tools on a core project: a deck's BPM is the project
 *       tempo (its own tempo sends nothing; another is the tempo control's change, BPM lock included), the loop is the
 *       scene's length (its own length sends nothing; another is the scene-length change, refused with words on a
 *       scene with tracks); deck:setBPM is core-aware in the IPC write gate, but not on a read-only document;
 *   (c) getAltGroupPinStates is routed on core (the empty map: no alt group can exist there), never NOT_IMPLEMENTED;
 *   (e) ENGINE_BUSY {reason: audioClassifying} reads as calm words, retryable, in the write result and the tool envelope;
 *   (f) an engine's stderr line is logged at the level its content names, not [error] for the whole stream.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { coreDeckSetBPM, defaultCoreDeckDeps } from '../core-deck-play';
import { FakeCore, coreState, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreScene } from '../core-document';
import { IntentLog } from '../intent-log';
import { CORE_AWARE_IPC_CHANNELS, coreIpcRefusal } from '../project-write-gate';
import { setCurrentCoreProject } from '../core-project-state';
import { CORE_TOOL_HANDLERS } from '../../tools/core/core-tool-handlers';
import { FakeCoreAltRotation } from './fixtures/core-alt-rotation-fake';
import { _setCoreAltRotationEngineForTests } from '../core-alt-rotation';
import type { CoreScene } from '../core-document';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tools/tool-core-classification';
import { runCoreRouted } from '../core-routed-call';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { dispatchCoreHostMethod } from '../core-host-methods';
import { AUDIO_CLASSIFYING_MESSAGE, coreWriteFailure, type CoreWriteFailure, type CoreWriteResult } from '../core-intents';
import { coreFailureResult } from '../../tools/lib/core-tool-result';
import { engineStderrLevel, splitEngineStderr } from '../engine-stderr-level';
import type { OperationResult } from '../../../shared/types/tool-registry.types';

let fake: FakeCore;

const submits = (): number => fake.submits().length;
const verse = () => {
  const d = activeCoreDocument()?.doc;
  return d ? findCoreScene(d.project, IDS.verse)?.scene : undefined;
};

function tool(name: string, params: Record<string, unknown>): Promise<OperationResult> {
  const h = (CORE_TOOL_HANDLERS as Record<string, (p: Record<string, unknown>) => Promise<OperationResult>>)[name];
  if (!h) throw new Error(`no core handler for ${name}`);
  return runCoreRouted(name, () => h(params));
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  fake = installFakeCore();
});

afterEach(() => {
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('(b) deck:setBPM on a core project', () => {
  it("the project's own tempo is a no-op: nothing sent, no intent", async () => {
    const tempo = activeCoreDocument()?.doc.project.tempo ?? 0;
    const before = submits();
    const saveTempo = jest.fn(async () => ({ success: true }));
    expect(await coreDeckSetBPM({ deckId: 'loop-a', bpm: tempo }, defaultCoreDeckDeps(), saveTempo)).toEqual({ success: true, bpm: tempo, unchanged: true });
    expect(await coreDeckSetBPM({ deckId: 'loop-b', bpm: tempo }, defaultCoreDeckDeps(), saveTempo)).toEqual({ success: true, bpm: tempo, unchanged: true });
    expect(saveTempo).not.toHaveBeenCalled();
    expect(submits()).toBe(before);
  });

  it('red team NIT: float noise around the project tempo is the same tempo (setTempo stores the value as given)', async () => {
    const tempo = activeCoreDocument()?.doc.project.tempo ?? 0;
    const saveTempo = jest.fn(async () => ({ success: true }));
    expect(await coreDeckSetBPM({ deckId: 'loop-a', bpm: tempo - 1e-9 }, defaultCoreDeckDeps(), saveTempo)).toMatchObject({ success: true, unchanged: true });
    expect(await coreDeckSetBPM({ deckId: 'loop-a', bpm: tempo + 0.01 }, defaultCoreDeckDeps(), saveTempo)).toMatchObject({ success: true });
    expect(saveTempo).toHaveBeenCalledTimes(1);
  });

  it("another tempo is the tempo control's change (deck:setGlobalBPM's path)", async () => {
    const saveTempo = jest.fn(async () => ({ success: true }));
    expect(await coreDeckSetBPM({ deckId: 'loop-a', bpm: 97 }, defaultCoreDeckDeps(), saveTempo)).toEqual({ success: true, bpm: 97 });
    expect(saveTempo).toHaveBeenCalledWith(97);
  });

  it('the real path: two scenes lock the tempo (the legacy BPM lock), refused in words, nothing written', async () => {
    const before = submits();
    const r = await coreDeckSetBPM({ deckId: 'loop-a', bpm: 97 });
    expect(r).toMatchObject({ success: false, bpmLocked: true });
    expect(r.error).toMatch(/lock/i);
    expect(submits()).toBe(before);
  });

  it('an unknown deck is refused', async () => {
    expect(await coreDeckSetBPM({ deckId: 'loop-z', bpm: 120 })).toMatchObject({ success: false, error: 'Deck not found: loop-z' });
  });

  it('deck:setBPM is core-aware, but not on a read-only document', () => {
    expect(CORE_AWARE_IPC_CHANNELS.has('deck:setBPM')).toBe(true);
    expect(coreIpcRefusal('deck:setBPM')).toBeNull();
    setCurrentCoreProject(coreState({ readOnly: true, mode: 'reader', readOnlyWhy: 'schemaNewer' }));
    expect(coreIpcRefusal('deck:setBPM')).toEqual(expect.objectContaining({ errorCode: 'read_only_project' }));
  });
});

describe('(b) deck_set_loop_bars / deck_set_bpm tools on a core project (tool = button)', () => {
  it('are core-routed', () => {
    for (const name of ['deck_set_loop_bars', 'deck_set_bpm']) {
      expect(CORE_ROUTED_TOOLS).toContain(name);
      expect(classifyToolForCore(name)).toEqual({ core: 'native', route: 'core' });
    }
  });

  it("deck_set_loop_bars at the scene's own length: success, nothing sent", async () => {
    await activeCoreDocument()?.store.resync();
    const before = submits();
    const r = await tool('deck_set_loop_bars', { deck: 'loop-a', bars: verse()?.lengthBars });
    expect(r.success).toBe(true);
    expect(r.changes).toMatchObject({ deckId: 'loop-a', mode: 'scene-length', sceneId: IDS.verse });
    expect(submits()).toBe(before);
  });

  it('deck_set_loop_bars to another length on a scene with tracks is that scene\'s length change, chords and all', async () => {
    const before = submits();
    const r = await tool('deck_set_loop_bars', { deck: 'loop-a', bars: 8 });
    expect(r).toMatchObject({ success: true, changes: { bars: 8, chordProgressionCleared: true } });
    expect(r.message).toMatch(/chords were cleared.*undo brings them back/);
    expect(r.events?.[0]).toMatchObject({ type: 'scene:bars-changed', payload: { sceneId: IDS.verse, bars: 8, chordsCleared: true } });
    expect(submits()).toBe(before + 1);
    expect(verse()?.lengthBars).toBe(8);
    expect(verse()?.tracks.length).toBeGreaterThan(0);
  });

  it('deck_set_loop_bars refuses a length outside 2/4/8/16 and a bad deck', async () => {
    expect((await tool('deck_set_loop_bars', { deck: 'loop-a', bars: 5 })).remediation?.category).toBe('unsupported_value');
    expect((await tool('deck_set_loop_bars', { deck: 'nope', bars: 4 })).remediation?.category).toBe('validation_failed');
  });

  it("deck_set_bpm at the project's tempo: success, no event, nothing sent; out of range is refused", async () => {
    const tempo = activeCoreDocument()?.doc.project.tempo ?? 0;
    const before = submits();
    const r = await tool('deck_set_bpm', { deck: 'loop-a', bpm: tempo });
    expect(r).toMatchObject({ success: true, changes: { deckId: 'loop-a', bpm: tempo, unchanged: true } });
    expect(r.events).toBeUndefined();
    expect(submits()).toBe(before);
    // D-674: Deck B is retired: loop-b is refused before anything is sent.
    expect(await tool('deck_set_bpm', { deck: 'loop-b', bpm: tempo })).toMatchObject({ success: false, error: 'DECK_B_RETIRED' });
    expect(submits()).toBe(before);
    expect((await tool('deck_set_bpm', { deck: 'loop-a', bpm: 500 })).remediation?.category).toBe('validation_failed');
  });

  it('deck_set_bpm to another tempo on a locked project: refused (bpm_locked), nothing sent', async () => {
    const before = submits();
    const r = await tool('deck_set_bpm', { deck: 'loop-a', bpm: 97 });
    expect(r).toMatchObject({ success: false, error: 'bpm_locked' });
    expect(submits()).toBe(before);
  });
});

describe('(c) getAltGroupPinStates on a core project', () => {
  it('is routed and answers the empty map (no NOT_IMPLEMENTED warning per panel mount)', async () => {
    expect(classifyHostMethodForCore('getAltGroupPinStates')).toEqual({ core: 'route' });
    const call = { pluginId: '@signalsandsorcery/synth-generator', activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID };
    // S-733: the pins are the core's (altGroups.getState); none pinned reads as the empty map
    const rotation = new FakeCoreAltRotation(() => ({ id: IDS.verse, buses: [], tracks: [] }) as unknown as CoreScene);
    _setCoreAltRotationEngineForTests(async () => rotation);
    try {
      await expect(dispatchCoreHostMethod(call, 'getAltGroupPinStates', [])).resolves.toEqual({});
      expect(rotation.calls).toEqual([{ method: 'altGroups.getState', params: { sceneId: IDS.verse } }]);
    } finally {
      _setCoreAltRotationEngineForTests(null);
    }
    // no core connection: still the empty map (a panel mount never fails for it)
    await expect(dispatchCoreHostMethod(call, 'getAltGroupPinStates', [])).resolves.toEqual({});
    // S-639 B7: pinning is routed (a group the document holds); S-740: a panel's grouping and removal too (after S-726)
    expect(classifyHostMethodForCore('setAltGroupPinned')).toEqual({ core: 'route' });
    for (const m of ['groupTrackAlternatives', 'removeTrackAlternative']) expect(classifyHostMethodForCore(m)).toEqual({ core: 'route' });
  });
});

function failure(r: CoreWriteResult<unknown>): CoreWriteFailure {
  if (r.ok) throw new Error('expected a failure');
  return r;
}

describe('(e) ENGINE_BUSY audioClassifying', () => {
  const busy = { ok: false as const, errorCode: 'ENGINE_BUSY', error: "An audio file's class is still being read; retry", details: { retryable: true, reason: 'audioClassifying' } };

  it('a write failure in calm words, retryable, the details kept', () => {
    const f = coreWriteFailure(busy);
    expect(f).toEqual({ ok: false, errorCode: 'ENGINE_BUSY', error: AUDIO_CLASSIFYING_MESSAGE, details: busy.details, retryable: true });
    expect(AUDIO_CLASSIFYING_MESSAGE).toBe('The audio is still loading. Try again in a moment.');
  });

  it('the tool envelope: audio_still_loading, retryable; another ENGINE_BUSY keeps engine_busy', () => {
    const r = coreFailureResult('add_sample_track', failure(coreWriteFailure(busy)));
    expect(r.error).toBe('audio_still_loading');
    expect(r.message).toContain(AUDIO_CLASSIFYING_MESSAGE);
    expect(r.remediation).toMatchObject({ category: 'concurrent_mutation_rejected', retryable: true });
    const other = coreFailureResult('x', failure(coreWriteFailure({ ok: false, errorCode: 'ENGINE_BUSY', error: 'busy' })));
    expect(other.error).toBe('engine_busy');
  });
});

describe('(f) engine stderr levels by content (red team AMEND: unrecognised stays error)', () => {
  it('the known chatter (allowlist) is info', () => {
    for (const line of [
      'Audio block size: 512  Rate: 48000',
      'sas-core: a plugin load resolved an app id to vst3 3e3c5b1a',
      'Settings file: /tmp/x/Settings.xml',
      'sas-core: plugin scan 1: Finished: 43 bundles, 43 probed, 0 pruned, 812 ms',
      'sas-core: RLIMIT_MEMLOCK soft unlimited -> unlimited (hard unlimited)',
      'Added VST3: Surge XT  [12 ms]',
      'Added AudioUnit: Kontakt 7  [3 secs]',
      'Creating Default Controllers...',
      'Cleaning up temp files..',
      'Rebuilding Wave Device List...',
      'MIDI Input devices scanned in: 3',
      'Default Wave Out: Output 1 (CUE L) + Output 2 (CUE R)',
      '----- Launched Plugin Scan Process',
      'Found MIDI in: all_midi_in ("All MIDI Ins") (enabled)',
      'Default MIDI Out:',
      'Default Wave Out:',
    ]) {
      expect([line, engineStderrLevel(line)]).toEqual([line, 'info']);
    }
  });

  it('the message-thread stall notices are warnings', () => {
    expect(engineStderrLevel('[IPCServer] Message thread has not drained IPC for 2500ms (held by plugin.scan). system.ping stays responsive; queued methods wait.')).toBe('warn');
    expect(engineStderrLevel('[IPCServer] Message thread recovered after a stall of ~2600ms')).toBe('warn');
  });

  it('real failures stay errors, allowlisted shape or not', () => {
    for (const line of [
      'sas-core: plugin host pid 4242 exited (signal 11)',
      'the plugin host died (signal 11)',
      'sas-core: cannot start the writer thread: Resource temporarily unavailable',
      'the writer thread is gone',
      'sas-fake-host --scan: protocol error: short frame',
      'protocol fault on chain 3',
      'handover violated: two writers',
      'breaker opens after 3 restarts',
      'audio underrun in block 1200',
      'CPU overload: 104%',
      'Segmentation fault: 11',
      'Killed: 9',
      '*** Leaked objects detected: 3 instance(s) of class AudioBuffer',
      'blob 9f2c corrupt',
      'sha mismatch on put',
      'the package is read-only',
      'write FAILED to TRACE path',
      '[IPCServer] track.create: Failed to assign track 1017 to scene 1014 — deleting orphan',
      'sas-core: WARNING: no crash log: the dir is missing',
      'some line nobody has seen before',
      '[SceneManager] Scene not found: 1014',
      'Added VST3: Broken  [crashed]',
    ]) {
      expect([line, engineStderrLevel(line)]).toEqual([line, 'error']);
    }
  });

  it('a level token counts only in brackets or as the first field (after a timestamp)', () => {
    expect(engineStderrLevel('[2026/11/13 20:06:33][tid:1][error] Failed to initialize Rust logging')).toBe('error');
    expect(engineStderrLevel('2026-11-13T20:06:33Z  WARN sas_core: slow scan')).toBe('warn');
    expect(engineStderrLevel('2026-11-13T20:06:33Z  INFO sas_core: scan done')).toBe('info');
    expect(engineStderrLevel('[info] the scan is done')).toBe('info');
    // a lower level never hides a word of failure
    expect(engineStderrLevel('INFO sas_core: the write failed')).toBe('warn');
    // a bare token mid-line is not a level
    expect(engineStderrLevel('opened the DEBUG panel')).toBe('error');
  });

  it('re-verify NIT: caution words make an allowlisted or info-tagged line at least a warning', () => {
    expect(engineStderrLevel('sas-core: plugin scan 3: Finished, 2 timed out')).toBe('warn');
    expect(engineStderrLevel('sas-core: plugin scan 3: Finished: 40 bundles, 2 skipped')).toBe('warn');
    expect(engineStderrLevel('Settings file: missing, using defaults')).toBe('warn');
    expect(engineStderrLevel('[info] the host is unreachable')).toBe('warn');
    expect(engineStderrLevel('2026-11-13T20:06:33Z  DEBUG sas_core: the scan hung, restarting it')).toBe('warn');
    expect(engineStderrLevel("[tid:4][trace] couldn't map the region")).toBe('warn');
    // an untagged, unlisted line with them stays an error; a clean allowlisted one stays info
    expect(engineStderrLevel('the writer is stuck')).toBe('error');
    expect(engineStderrLevel('sas-core: plugin scan 3: Finished: 40 bundles, 40 probed, 0 pruned, 812 ms')).toBe('info');
  });

  it('re-verify NIT: a bracketed level counts only at the line start (after a timestamp / bracketed prefix)', () => {
    expect(engineStderrLevel('write failed [debug]')).toBe('error');
    expect(engineStderrLevel('Settings file: /tmp/x [warn].xml')).toBe('info'); // a later bracket is not a level
    expect(engineStderrLevel('[2026/11/13 20:06:33][tid:1][info] scan done')).toBe('info');
    expect(engineStderrLevel('[tid:7][warn] slow scan')).toBe('warn');
    expect(engineStderrLevel('2026-11-13T20:06:33Z [debug] scan done')).toBe('info');
  });

  it('a chunk splits into runs of one level, in order, blank lines dropped', () => {
    expect(splitEngineStderr('Audio block size: 512  Rate: 48000\nSettings file: x\n\nERROR: could not open device\nAdded VST3: Vital  [3 ms]\n')).toEqual([
      { level: 'info', text: 'Audio block size: 512  Rate: 48000\nSettings file: x' },
      { level: 'error', text: 'ERROR: could not open device' },
      { level: 'info', text: 'Added VST3: Vital  [3 ms]' },
    ]);
  });
});
