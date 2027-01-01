/**
 * @jest-environment node
 *
 * S-536 (app half) + S-541: plugin editor windows on projects of the engine core, in the core's real shapes
 * (sas-engine-core `s536-editors` 23e9527 editors.rs / plugins.rs; `e-capture` 40557c5 live_chains.rs and
 * plugin_capture.rs):
 *   - the panel host's editor methods (`showInstrumentEditor`, `hideInstrumentEditor`, `showTrackExternalFxEditor`,
 *     `showPanelBusFxEditor`) and the agent tools (`instrument_open_editor`, `instrument_close_editor`,
 *     `fx_open_editor`) address the document's chains and call the core's C++-parity wire (`plugin.showEditor
 *     {trackId, pluginIndex, guardEditorReset}`, `plugin.hideEditor`, `panelBus.showFxEditor {panelBusId}`), with
 *     the C++ app's guard rule; `{success: false}` (no window for the row) is a clear failure;
 *   - `event.pluginEditorUnavailable` is told ("couldn't open its window"), `pluginEditorClosed {childDied}` too (the
 *     windows of one restart in one toast); every other close says nothing; the sound gate ends the window's source;
 *   - S-541: `projectNotice pluginResolved {slotId, code}` clears the matching held notice, `pluginStateLost {slotId}`
 *     is a one-off toast naming the plugin and the track.
 * D-418: with no core project open nothing here runs: the legacy bodies and tools are untouched (pinned below).
 * No engine, no DB, no real user data: a recording fake engine, the S4/S5 fake core and a scripted session transcript.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { IDS } from './fixtures/core-s3-transcripts';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeHostCore } from './fixtures/core-s5-fake-host';
import { getCurrentCoreProject, setCurrentCoreProject } from '../core-project-state';
import { dispatchCoreHostMethod, type CoreHostCall } from '../core-host-methods';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { _setCoreEditorEngineForTests, _setCoreEditorScanForTests, notAnInstrumentWords, unknownSlotKindWords, type CoreEditorEngine } from '../core-plugin-editors';
import { _setFirstScanNameWaitForTests } from '../core-plugin-hosting';
import { CORE_TOOL_HANDLERS } from '../../tools/core/core-tool-handlers';
import { CORE_ROUTED_DOC_FREE, classifyToolForCore } from '../../tools/tool-core-classification';
import { runCoreRouted } from '../core-routed-call';
import { PluginError } from '../../../shared/types/plugin-sdk.types';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { RunRecorder } from '../run-recorder';
import { __resetSoundActivityForTesting, canAnythingSound, liveSoundSources, noteSoundCallSent, noteSoundEngineEvent } from '../../../audio-engine/sound-activity';
import { applyPlaybackNotice, noticeNamesOf, type CoreNoticeNames } from '../core-playback-notices';
import { childDiedBanner, editorEventStep } from '../core-editor-notices';
import { defaultSlotName } from '../../tools/lib/resolver-source';
import { activeCoreDocument } from '../core-document-runtime';
import { LibraryIndex } from '../../library/library-index';
import { makeCoreProjectClient, type CoreProjectEngine } from '../core-project-client';
import { _resetCoreProjectSessionForTests, coreProjectStatus, flushCorePlaybackEvents, openCoreProject, setCoreProjectSessionDeps, type CoreProjectSessionDeps, type CoreSessionToast } from '../core-project-session';
import { parseCoreSnapshot } from '../core-document';

type Json = Record<string, unknown>;

/** An external effect added to Synth Lead's chain (index 4) and to the drum bus (index 0). */
const SLOT_VERB = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd7';
const SLOT_BUS_COMP = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd8';
const VERB_ID = 'VST3-ValhallaVintageVerb-0a0b0c0d-0e0f1a1b';

function sceneOf(project: Json, id: string): Json {
  for (const d of project.decks as Array<{ scenes: Json[] }>) for (const s of d.scenes) if (s.id === id) return s;
  throw new Error(`no scene ${id}`);
}

function trackOf(project: Json, id: string): Json {
  for (const d of project.decks as Array<{ scenes: Json[] }>) for (const s of d.scenes) for (const t of s.tracks as Json[]) if (t.id === id) return t;
  throw new Error(`no track ${id}`);
}

/** The engine client the editor calls reach (the core's wire answers, recorded). */
class FakeEditorEngine implements CoreEditorEngine {
  readonly calls: Array<{ method: string; params: Json }> = [];
  show: BridgeResult<{ success: boolean }> = { ok: true, data: { success: true } };
  bus: BridgeResult<void> = { ok: true, data: undefined };
  showPluginEditor(trackId: string, pluginIndex: number, guardEditorReset?: boolean): Promise<BridgeResult<{ success: boolean }>> {
    // The mixin's default is false (engine-mixins/plugin.ts): what goes on the wire.
    this.calls.push({ method: 'plugin.showEditor', params: { trackId, pluginIndex, guardEditorReset: guardEditorReset ?? false } });
    return Promise.resolve(this.show);
  }
  hidePluginEditor(trackId: string, pluginIndex: number): Promise<BridgeResult<{ success: boolean }>> {
    this.calls.push({ method: 'plugin.hideEditor', params: { trackId, pluginIndex } });
    return Promise.resolve({ ok: true, data: { success: true } });
  }
  showPanelBusFxEditor(panelBusId: string, pluginIndex: number): Promise<BridgeResult<void>> {
    this.calls.push({ method: 'panelBus.showFxEditor', params: { panelBusId, pluginIndex } });
    return Promise.resolve(this.bus);
  }
}

let engine: FakeEditorEngine;

function openCore(): FakeHostCore {
  const fake = new FakeHostCore();
  const lead = trackOf(fake.project, IDS.lead);
  (lead.chain as Json[]).push({ type: 'external', id: SLOT_VERB, enabled: true, format: 'vst3', identifier: VERB_ID, stateRef: null });
  // The app's records of what it loaded (core-plugin-hosting.ts recordPlugin): what tells the instrument from an effect
  // when the scan cannot (never the slot's index).
  lead.meta = {
    ...(lead.meta as Json),
    'app.plugins': {
      [IDS.slotLeadSynth]: { pluginId: 'Surge XT', name: 'Surge XT', kind: 'instrument' },
      [SLOT_VERB]: { pluginId: VERB_ID, name: 'ValhallaVintageVerb', kind: 'fx' },
    },
  };
  const verse = sceneOf(fake.project, IDS.verse);
  (verse.buses as Json[])[0] = {
    ...(verse.buses as Json[])[0],
    chain: [{ type: 'external', id: SLOT_BUS_COMP, enabled: true, format: 'vst3', identifier: 'VST3-TDR Kotelnikov-1a1b1c1d-2a2b2c2d', stateRef: null }],
  };
  const bass = trackOf(fake.project, IDS.bass);
  bass.meta = { ...(bass.meta as Json), 'app.plugins': { [IDS.slotBassSynth]: { pluginId: 'VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b', name: 'TAL-BassLine-101', kind: 'instrument' } } };
  installFakeCore(fake);
  return fake;
}

function call(pluginId: string, activeSceneId: string | null = IDS.verse): CoreHostCall {
  const ref = getCurrentCoreProject()?.id;
  if (!ref) throw new Error('no core project');
  return { pluginId, activeSceneId, projectRef: ref };
}

async function host(pluginId: string, method: string, args: unknown[], scene: string | null = IDS.verse): Promise<unknown> {
  const p = dispatchCoreHostMethod(call(pluginId, scene), method, args);
  if (!p) throw new Error(`${method} is not routed`);
  return p;
}

async function hostError(pluginId: string, method: string, args: unknown[], scene: string | null = IDS.verse): Promise<PluginError> {
  try {
    await host(pluginId, method, args, scene);
  } catch (e) {
    if (e instanceof PluginError) return e;
    throw e;
  }
  throw new Error(`${method} did not fail`);
}

function tool(name: string, params: Json): Promise<OperationResult> {
  const h = CORE_TOOL_HANDLERS[name];
  if (!h) throw new Error(`no core handler for ${name}`);
  return runCoreRouted(name, () => h(params));
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  engine = new FakeEditorEngine();
  _setCoreEditorEngineForTests(async () => engine);
  _setCoreEditorScanForTests(async () => null);
});

afterEach(() => {
  uninstallFakeCore();
  _setCoreEditorEngineForTests(null);
  _setCoreEditorScanForTests(null);
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------
// The panel host
// ---------------------------------------------------------------------------------------------------------------

describe('the panel host opens and closes plugin windows on the core', () => {
  it('the four editor methods are routed to core handlers on core projects (no longer refused as B4)', () => {
    for (const m of ['showInstrumentEditor', 'hideInstrumentEditor', 'showTrackExternalFxEditor', 'showPanelBusFxEditor']) {
      expect([m, classifyHostMethodForCore(m)]).toEqual([m, { core: 'route' }]);
    }
  });

  it('showInstrumentEditor: plugin.showEditor on the chain\'s first slot, the C++ app\'s guard rule (Surge XT opts out)', async () => {
    openCore();
    await expect(host('sas-bass', 'showInstrumentEditor', [IDS.bass])).resolves.toBeUndefined();
    await expect(host('sas-synth', 'showInstrumentEditor', [IDS.lead])).resolves.toBeUndefined();
    expect(engine.calls).toEqual([
      { method: 'plugin.showEditor', params: { trackId: IDS.bass, pluginIndex: 0, guardEditorReset: true } },
      { method: 'plugin.showEditor', params: { trackId: IDS.lead, pluginIndex: 0, guardEditorReset: false } },
    ]);
  });

  it('a window the core has no row for ({success: false}) and an engine error are ENGINE_ERROR, named', async () => {
    openCore();
    engine.show = { ok: true, data: { success: false } };
    const none = await hostError('sas-bass', 'showInstrumentEditor', [IDS.bass]);
    expect(none.code).toBe('ENGINE_ERROR');
    expect(none.message).toBe('Failed to show editor: the new engine has no window to open for "TAL-BassLine-101" right now (it is still loading, failed to load, or has no editor)');
    expect(none.details).toEqual({ reason: 'NO_WINDOW', plugin: 'TAL-BassLine-101' });
    engine.show = { ok: false, error: 'trackId is required' };
    const err = await hostError('sas-bass', 'showInstrumentEditor', [IDS.bass]);
    expect([err.code, err.message]).toEqual(['ENGINE_ERROR', 'Failed to show editor: trackId is required']);
  });

  it('ownership as the legacy host asserts it: another panel\'s track is NOT_OWNED and nothing is sent; an empty chain is PLUGIN_NOT_FOUND', async () => {
    openCore();
    expect((await hostError('sas-synth', 'showInstrumentEditor', [IDS.bass])).code).toBe('NOT_OWNED');
    expect((await hostError('sas-synth', 'hideInstrumentEditor', [IDS.bass])).code).toBe('NOT_OWNED');
    expect((await hostError('sas-synth', 'showTrackExternalFxEditor', [IDS.bass, 0])).code).toBe('NOT_OWNED');
    expect((await hostError('sas-synth', 'showInstrumentEditor', [IDS.lead2])).code).toBe('PLUGIN_NOT_FOUND');
    expect(engine.calls).toEqual([]);
  });

  it('S4: the NOT_OWNED words are a window\'s: another panel\'s track says so; a track no panel owns says where it opens', async () => {
    openCore();
    const other = await hostError('sas-synth', 'showInstrumentEditor', [IDS.bass]);
    expect(other.message).toBe('Plugin "sas-synth" can\'t open the plugin windows of "Bass": this track belongs to another panel (sas-bass)');
    expect(other.details).toEqual({ pluginId: 'sas-synth', trackId: IDS.bass, reason: 'EDITOR_NOT_OWNED', owner: 'sas-bass' });
    const nobody = await hostError('sas-bass', 'showTrackExternalFxEditor', [IDS.chorusPad, 0], IDS.chorus);
    expect(nobody.code).toBe('NOT_OWNED');
    expect(nobody.message).toBe('Plugin "sas-bass" can\'t open the plugin windows of "Pad": no panel owns this track (it was made outside the panels), so its windows open from the agent or the CLI (instrument_open_editor, fx_open_editor)');
    expect(nobody.message).not.toMatch(/read-only/);
    expect(engine.calls).toEqual([]);
  });

  it('S2: a {success: false} answer ends the window\'s sound source on the core path (the core sends no event for it)', async () => {
    openCore();
    __resetSoundActivityForTesting();
    try {
      engine.show = { ok: true, data: { success: false } };
      // what the engine client does when it sends plugin.showEditor (engine-client-core.ts)
      noteSoundCallSent('plugin.showEditor', { trackId: IDS.bass, pluginIndex: 0 }, 0);
      await hostError('sas-bass', 'showInstrumentEditor', [IDS.bass]);
      noteSoundCallSent('plugin.showEditor', { trackId: IDS.lead, pluginIndex: 4 }, 0);
      await hostError('sas-synth', 'showTrackExternalFxEditor', [IDS.lead, 4]);
      expect(liveSoundSources()).toEqual([]);
      // an opened window keeps its source (until its close)
      engine.show = { ok: true, data: { success: true } };
      noteSoundCallSent('plugin.showEditor', { trackId: IDS.bass, pluginIndex: 0 }, 0);
      await host('sas-bass', 'showInstrumentEditor', [IDS.bass]);
      expect(liveSoundSources()).toEqual([`editor:${IDS.bass}:0`]);
    } finally {
      __resetSoundActivityForTesting();
    }
  });

  it('hideInstrumentEditor: plugin.hideEditor on the instrument; nothing for a track with no plugin', async () => {
    openCore();
    await expect(host('sas-synth', 'hideInstrumentEditor', [IDS.lead])).resolves.toBeUndefined();
    await expect(host('sas-synth', 'hideInstrumentEditor', [IDS.lead2])).resolves.toBeUndefined();
    expect(engine.calls).toEqual([{ method: 'plugin.hideEditor', params: { trackId: IDS.lead, pluginIndex: 0 } }]);
  });

  it('showTrackExternalFxEditor: an external effect by its chain index (no guard); the instrument and built-ins are refused in the legacy words', async () => {
    openCore();
    await expect(host('sas-synth', 'showTrackExternalFxEditor', [IDS.lead, 4])).resolves.toBeUndefined();
    expect(engine.calls).toEqual([{ method: 'plugin.showEditor', params: { trackId: IDS.lead, pluginIndex: 4, guardEditorReset: false } }]);
    for (const i of [0, 1, 9, -1]) {
      const e = await hostError('sas-synth', 'showTrackExternalFxEditor', [IDS.lead, i]);
      expect([i, e.code, e.message]).toEqual([i, 'ENGINE_ERROR', `No external FX at chain index ${i} on track ${IDS.lead} — the instrument and built-in FX are not addressable here`]);
    }
    expect(engine.calls).toHaveLength(1);
    engine.show = { ok: true, data: { success: false } };
    expect((await hostError('sas-synth', 'showTrackExternalFxEditor', [IDS.lead, 4])).message).toMatch(/^Failed to open FX editor at 4: the new engine has no window to open for "ValhallaVintageVerb"/);
  });

  it('the scan decides an External at index 0 when it knows it (as the legacy filter): an effect there opens', async () => {
    openCore();
    _setCoreEditorScanForTests(async () => ({ instruments: new Set<string>(), fx: new Set(['VST3-TAL-BassLine-101-1a2b3c4d-5e6f7a8b']) }));
    await expect(host('sas-bass', 'showTrackExternalFxEditor', [IDS.bass, 0])).resolves.toBeUndefined();
    _setCoreEditorScanForTests(async () => ({ instruments: new Set([VERB_ID]), fx: new Set<string>() }));
    expect((await hostError('sas-synth', 'showTrackExternalFxEditor', [IDS.lead, 4])).code).toBe('ENGINE_ERROR');
    expect(engine.calls).toEqual([{ method: 'plugin.showEditor', params: { trackId: IDS.bass, pluginIndex: 0, guardEditorReset: false } }]);
  });

  describe('2026-12-05 smoke: the slot\'s kind decides, never its index (an effect alone on a MIDI track)', () => {
    /** A bare VST3 class id: the identifier of a slot the core loaded by app id (not in the scan's id sets). */
    const FX_CLASS = '0123456789abcdef0123456789abcdef';
    const SLOT_FX = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd9';

    /** Bass (MIDI, no audio clips) with ONE External, an effect by bare class id, and no instrument. */
    function openEffectOnly(record: 'fx' | 'instrument' | null): void {
      const fake = new FakeHostCore();
      const bass = trackOf(fake.project, IDS.bass);
      bass.chain = [{ type: 'external', id: SLOT_FX, enabled: true, format: 'vst3', identifier: FX_CLASS, stateRef: null }];
      if (record) bass.meta = { ...(bass.meta as Json), 'app.plugins': { [SLOT_FX]: { pluginId: 'VST3-TDR Nova-1a1b1c1d-2a2b2c2d', name: 'TDR Nova', classId: FX_CLASS, kind: record } } };
      installFakeCore(fake);
    }

    beforeEach(() => _setFirstScanNameWaitForTests(0));
    afterEach(() => _setFirstScanNameWaitForTests(null));

    it('the app\'s record says fx: the effect at index 0 opens (no guard), by the panel host and by fx_open_editor', async () => {
      openEffectOnly('fx');
      await expect(host('sas-bass', 'showTrackExternalFxEditor', [IDS.bass, 0])).resolves.toBeUndefined();
      const r = await tool('fx_open_editor', { track: IDS.bass, fx: 'TDR Nova' });
      expect(r).toMatchObject({ success: true, changes: { track: 'Bass', fxIndex: 0 } });
      expect(engine.calls).toEqual([
        { method: 'plugin.showEditor', params: { trackId: IDS.bass, pluginIndex: 0, guardEditorReset: false } },
        { method: 'plugin.showEditor', params: { trackId: IDS.bass, pluginIndex: 0, guardEditorReset: false } },
      ]);
    });

    it('no record: the scan\'s entry for the bare class id decides (fx opens, instrument is refused)', async () => {
      openEffectOnly(null);
      const asked: string[] = [];
      let kind: 'fx' | 'instrument' = 'fx';
      _setCoreEditorScanForTests(async () => ({
        instruments: new Set<string>(),
        fx: new Set<string>(),
        kindOfClassId: async (c: string) => {
          asked.push(c);
          return c === FX_CLASS ? kind : null;
        },
      }));
      await expect(host('sas-bass', 'showTrackExternalFxEditor', [IDS.bass, 0])).resolves.toBeUndefined();
      kind = 'instrument';
      const e = await hostError('sas-bass', 'showTrackExternalFxEditor', [IDS.bass, 0]);
      expect(e.message).toBe(`No external FX at chain index 0 on track ${IDS.bass} — the instrument and built-in FX are not addressable here`);
      expect(asked).toEqual([FX_CLASS, FX_CLASS]);
      expect(engine.calls).toEqual([{ method: 'plugin.showEditor', params: { trackId: IDS.bass, pluginIndex: 0, guardEditorReset: false } }]);
    });

    it('the record says instrument: refused as the instrument; its instrument editor still opens, guarded', async () => {
      openEffectOnly('instrument');
      const e = await hostError('sas-bass', 'showTrackExternalFxEditor', [IDS.bass, 0]);
      expect(e.message).toBe(`No external FX at chain index 0 on track ${IDS.bass} — the instrument and built-in FX are not addressable here`);
      await expect(host('sas-bass', 'showInstrumentEditor', [IDS.bass])).resolves.toBeUndefined();
      expect(engine.calls).toEqual([{ method: 'plugin.showEditor', params: { trackId: IDS.bass, pluginIndex: 0, guardEditorReset: true } }]);
    });

    it('nothing describes the slot (no record, no scan entry): refused, saying so, at any index', async () => {
      openEffectOnly(null);
      const e = await hostError('sas-bass', 'showTrackExternalFxEditor', [IDS.bass, 0]);
      expect(e.message).toBe(unknownSlotKindWords(IDS.bass, 0));
      expect(e.message).toMatch(/^Can't tell whether the plugin at chain index 0 on track .* is an effect or the instrument/);
      expect(engine.calls).toEqual([]);
    });

    it('instrument editor: a track whose only plugin is an effect refuses (never opens the effect with the guard)', async () => {
      openEffectOnly('fx');
      const e = await hostError('sas-bass', 'showInstrumentEditor', [IDS.bass]);
      expect([e.code, e.details?.reason]).toEqual(['PLUGIN_NOT_FOUND', 'NOT_INSTRUMENT']);
      expect(e.message).toBe(notAnInstrumentWords(IDS.bass, FX_CLASS));
      const r = await tool('instrument_open_editor', { track: 'Bass' });
      expect(r).toMatchObject({ success: false, message: 'No instrument on "Bass"', error: notAnInstrumentWords(IDS.bass, FX_CLASS) });
      expect(r.remediation?.category).toBe('track_not_found');
      // the scan's class-id entry says effect (no record): the same refusal
      openEffectOnly(null);
      _setCoreEditorScanForTests(async () => ({ instruments: new Set<string>(), fx: new Set<string>(), kindOfClassId: async (c: string) => (c === FX_CLASS ? 'fx' : null) }));
      expect((await hostError('sas-bass', 'showInstrumentEditor', [IDS.bass])).details?.reason).toBe('NOT_INSTRUMENT');
      expect(engine.calls).toEqual([]);
    });

    it('instrument editor: the instrument at chain[0] (by record, or by the scan\'s class-id entry) opens with the guard', async () => {
      openEffectOnly('instrument');
      await expect(host('sas-bass', 'showInstrumentEditor', [IDS.bass])).resolves.toBeUndefined();
      openEffectOnly(null);
      _setCoreEditorScanForTests(async () => ({ instruments: new Set<string>(), fx: new Set<string>(), kindOfClassId: async (c: string) => (c === FX_CLASS ? 'instrument' : null) }));
      const r = await tool('instrument_open_editor', { track: 'Bass' });
      expect(r).toMatchObject({ success: true });
      expect(engine.calls).toEqual([
        { method: 'plugin.showEditor', params: { trackId: IDS.bass, pluginIndex: 0, guardEditorReset: true } },
        { method: 'plugin.showEditor', params: { trackId: IDS.bass, pluginIndex: 0, guardEditorReset: true } },
      ]);
    });

    it('instrument editor: a first plugin nothing describes is refused, saying so', async () => {
      openEffectOnly(null);
      const e = await hostError('sas-bass', 'showInstrumentEditor', [IDS.bass]);
      expect([e.code, e.details?.reason]).toEqual(['PLUGIN_NOT_FOUND', 'UNKNOWN_KIND']);
      expect(e.message).toMatch(/^Can't tell whether the first plugin on track .* is an instrument or an effect/);
      const r = await tool('instrument_open_editor', { track: 'Bass' });
      expect(r).toMatchObject({ success: false, message: 'Can\'t tell whether "Bass" has an instrument' });
      expect(r.remediation?.category).toBe('unknown');
      expect(engine.calls).toEqual([]);
    });
  });

  it('showPanelBusFxEditor: the panel\'s bus in the active scene (panelBus.showFxEditor {panelBusId: the bus uuid})', async () => {
    openCore();
    await expect(host('sas-bass', 'showPanelBusFxEditor', [IDS.verse, 0])).resolves.toBeUndefined();
    expect(engine.calls).toEqual([{ method: 'panelBus.showFxEditor', params: { panelBusId: IDS.drumBus, pluginIndex: 0 } }]);
    // the core's refusal, in the legacy host's words
    engine.bus = { ok: false, error: 'Failed to open FX editor on bus' };
    expect((await hostError('sas-bass', 'showPanelBusFxEditor', [IDS.verse, 0])).message).toBe('Failed to open bus FX editor: Failed to open FX editor on bus');
    // not the active scene; a panel with no bus there; a row that is not an External
    expect((await hostError('sas-bass', 'showPanelBusFxEditor', [IDS.chorus, 0])).code).toBe('NO_ACTIVE_SCENE');
    // S4: the scene has a bus, but none of this panel's tracks route to one: not "no bus"
    const notTheirs = await hostError('sas-synth', 'showPanelBusFxEditor', [IDS.verse, 0]);
    expect([notTheirs.code, notTheirs.details?.reason]).toEqual(['NOT_OWNED', 'BUS_NOT_OWNED']);
    expect(notTheirs.message).toBe('Failed to open bus FX editor: none of the buses in this scene belongs to this panel (none of its own tracks route to one)');
    // a scene with no bus at all: "no bus"
    const noBus = await hostError('sas-bass', 'showPanelBusFxEditor', [IDS.chorus, 0], IDS.chorus);
    expect([noBus.code, noBus.message]).toEqual(['ENGINE_ERROR', 'Failed to open bus FX editor: the panel has no bus in this scene']);
    expect((await hostError('sas-bass', 'showPanelBusFxEditor', [IDS.verse, 3])).message).toBe('Failed to open bus FX editor: No external FX at chain index 3 on the bus');
    expect(engine.calls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The agent tools
// ---------------------------------------------------------------------------------------------------------------

describe('the editor tools on a core project', () => {
  it('are core-routed (no longer unsupported plugin hosting)', () => {
    for (const t of ['instrument_open_editor', 'instrument_close_editor', 'fx_open_editor']) {
      expect([t, classifyToolForCore(t)]).toEqual([t, { core: 'native', route: 'core' }]);
      // S3: a window open writes nothing: they run on a read-only document too
      expect([t, CORE_ROUTED_DOC_FREE.has(t)]).toEqual([t, true]);
    }
  });

  it('instrument_open_editor / _close_editor: the legacy envelopes, the document\'s instrument', async () => {
    openCore();
    const opened = await tool('instrument_open_editor', { track: 'Bass' });
    expect(opened).toMatchObject({ success: true, message: 'Opened the TAL-BassLine-101 editor for "Bass"', changes: { track: 'Bass', pluginName: 'TAL-BassLine-101' } });
    const closed = await tool('instrument_close_editor', { track: 'Bass' });
    expect(closed).toMatchObject({ success: true, message: 'Closed the instrument editor for "Bass"', changes: { track: 'Bass' } });
    expect(engine.calls).toEqual([
      { method: 'plugin.showEditor', params: { trackId: IDS.bass, pluginIndex: 0, guardEditorReset: true } },
      { method: 'plugin.hideEditor', params: { trackId: IDS.bass, pluginIndex: 0 } },
    ]);
    const none = await tool('instrument_open_editor', { track: IDS.lead2 });
    expect(none).toMatchObject({ success: false, error: 'no instrument plugin' });
    expect(none.message).toMatch(/^No instrument on "/);
    engine.show = { ok: true, data: { success: false } };
    const refused = await tool('instrument_open_editor', { track: 'Bass' });
    expect(refused).toMatchObject({ success: false, message: 'Failed to open editor for "Bass"' });
    expect(refused.remediation?.category).toBe('engine_unreachable');
  });

  it('fx_open_editor: an external effect by selector; a built-in is refused in the legacy words', async () => {
    openCore();
    const r = await tool('fx_open_editor', { track: IDS.lead, fx: 'ValhallaVintageVerb' });
    expect(r).toMatchObject({ success: true, changes: { track: 'Synth Lead', fxIndex: 4 } });
    expect(engine.calls).toEqual([{ method: 'plugin.showEditor', params: { trackId: IDS.lead, pluginIndex: 4, guardEditorReset: false } }]);
    const builtIn = await tool('fx_open_editor', { track: IDS.lead, fx: 'delay' });
    expect(builtIn.success).toBe(false);
    expect(builtIn.error).toBe(`No external FX at chain index 2 on track ${IDS.lead} — the instrument and built-in FX are not addressable here`);
    expect(engine.calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The words (pure)
// ---------------------------------------------------------------------------------------------------------------

describe('the editor events and S-541 notices, in words naming the plugin and the track', () => {
  let names: CoreNoticeNames;
  beforeEach(() => {
    openCore();
    const d = activeCoreDocument();
    if (!d) throw new Error('no document');
    names = noticeNamesOf(d.doc.project, (s) => defaultSlotName(s));
  });

  const ev = (o: Json): Json => ({ trackId: IDS.lead, pluginId: IDS.slotLeadSynth, pluginIndex: 0, name: 'Surge XT', hosting: 'sandbox', ...o });

  it('pluginEditorUnavailable: "couldn\'t open its window"; the event\'s own name when the document has no such slot', () => {
    expect(editorEventStep('pluginEditorUnavailable', ev({}), names)).toEqual({
      kind: 'toast',
      banner: { severity: 'warning', title: 'Plugin window unavailable', message: '"Surge XT" on "Synth Lead" couldn\'t open its window.', sticky: false },
    });
    const gone = editorEventStep('pluginEditorUnavailable', ev({ pluginId: 'gone', name: 'Diva' }), names);
    expect(gone.kind === 'toast' && gone.banner.message).toBe('"Diva" on "Synth Lead" couldn\'t open its window.');
    const bare = editorEventStep('pluginEditorUnavailable', { trackId: 'x', pluginId: 'y', name: '' }, null);
    expect(bare.kind === 'toast' && bare.banner.message).toBe('A plugin couldn\'t open its window.');
    // a bus slot is named by its bus
    const bus = editorEventStep('pluginEditorUnavailable', ev({ trackId: IDS.drumBus, pluginId: SLOT_BUS_COMP, name: 'TDR Kotelnikov' }), names);
    expect(bus.kind === 'toast' && bus.banner.message).toBe('"TDR Kotelnikov" on the Sas bass bus in "Verse" couldn\'t open its window.');
  });

  it('pluginEditorUnavailable of a master monitor effect: on the master output, never looked up in the document', () => {
    const master = { owner: 'masterMonitor', pluginId: IDS.slotLeadSynth, pluginIndex: 1, name: 'SoundID', hosting: 'sandbox' };
    expect(editorEventStep('pluginEditorUnavailable', master, names)).toEqual({
      kind: 'toast',
      banner: { severity: 'warning', title: 'Plugin window unavailable', message: '"SoundID" on the master output couldn\'t open its window.', sticky: false },
    });
    const bare = editorEventStep('pluginEditorUnavailable', { ...master, name: '' }, null);
    expect(bare.kind === 'toast' && bare.banner.message).toBe('An effect on the master output couldn\'t open its window.');
  });

  it('pluginEditorClosed: only childDied is told ("the plugin host restarted; reopen the window"), gathered per restart', () => {
    for (const reason of ['user', 'hide', 'closeAll', 'unload', 'unavailable', 'somethingNew']) {
      expect([reason, editorEventStep('pluginEditorClosed', ev({ reason }), names)]).toEqual([reason, { kind: 'none' }]);
    }
    expect(editorEventStep('pluginEditorClosed', ev({ reason: 'childDied' }), names)).toEqual({ kind: 'childDied', phrase: '"Surge XT" on "Synth Lead"' });
    expect(childDiedBanner(['"Surge XT" on "Synth Lead"'])).toEqual({
      severity: 'warning',
      title: 'Plugin window closed',
      message: 'The plugin host restarted, so the window of "Surge XT" on "Synth Lead" closed; reopen the window.',
      sticky: false,
    });
    expect(childDiedBanner(['"A" on "X"', '"B" on "Y"', '"A" on "X"']).message).toBe('The plugin host restarted, so the windows of "A" on "X" and "B" on "Y" closed; reopen the windows.');
    expect(editorEventStep('projectNotice', ev({}), names)).toEqual({ kind: 'none' });
  });

  it('S-541 pluginStateLost: a one-off toast naming the plugin and the track; nothing held', () => {
    const step = applyPlaybackNotice([], { kind: 'pluginStateLost', slotId: IDS.slotLeadSynth, reason: 'noAnswer' }, names);
    expect(step?.toast).toEqual({
      severity: 'warning',
      title: 'Plugin edit lost',
      message: '"Surge XT" on "Synth Lead": an unsaved change in its window couldn\'t be kept; it has its last saved settings.',
      sticky: false,
    });
    expect(step?.issues).toEqual([]);
  });

  it('S-541 pluginResolved {slotId, code}: the matching notice clears, silently; a newer code for the slot stays', () => {
    const notResolved = (code: string): Json => ({ kind: 'pluginNotResolved', slotId: IDS.slotBassSynth, ownerId: IDS.bass, code, reason: '' });
    const unreadable = { kind: 'pluginStateUnreadable', slotId: IDS.slotBassSynth, ownerId: IDS.bass, reason: 'blob missing' };
    let issues = applyPlaybackNotice([], { ...notResolved('notInScanRecord'), kind: 'pluginNotResolved' }, names)?.issues ?? [];
    issues = applyPlaybackNotice(issues, { ...unreadable }, names)?.issues ?? [];
    issues = applyPlaybackNotice(issues, { kind: 'zoneOverBudget', reason: 'budget', zones: [{ trackId: IDS.drums, slotId: IDS.slotSampler, sample: 'a.wav', reason: 'budget' }], unwiredBytes: 1, budget: 1 }, names)?.issues ?? [];
    expect(issues.map((i) => i.key)).toEqual([`pluginNotResolved:${IDS.slotBassSynth}`, `pluginStateUnreadable:${IDS.slotBassSynth}`, 'zoneOverBudget']);
    // an older code of the slot: the held (newer) one is still true
    const stale = applyPlaybackNotice(issues, { kind: 'pluginResolved', slotId: IDS.slotBassSynth, code: 'scanRecordAbsent' }, names);
    expect(stale).toEqual({ issues, toast: null });
    // the unreadable notice only
    const one = applyPlaybackNotice(issues, { kind: 'pluginResolved', slotId: IDS.slotBassSynth, code: 'pluginStateUnreadable' }, names);
    expect(one?.toast).toBeNull();
    expect(one?.issues.map((i) => i.key)).toEqual([`pluginNotResolved:${IDS.slotBassSynth}`, 'zoneOverBudget']);
    // the scan code held
    const two = applyPlaybackNotice(one?.issues ?? [], { kind: 'pluginResolved', slotId: IDS.slotBassSynth, code: 'notInScanRecord' }, names);
    expect(two?.issues.map((i) => i.key)).toEqual(['zoneOverBudget']);
    // the earlier {slotId} (no code): every notice of the slot; another slot's are kept
    const all = applyPlaybackNotice(issues, { kind: 'pluginResolved', slotId: IDS.slotBassSynth }, names);
    expect(all?.issues.map((i) => i.key)).toEqual(['zoneOverBudget']);
    expect(applyPlaybackNotice(issues, { kind: 'pluginResolved', slotId: IDS.slotLeadSynth, code: 'notInScanRecord' }, names)?.issues).toEqual(issues);
  });

  it('a pluginNotResolved told again in the same words keeps its newest code (what pluginResolved names)', () => {
    const a = applyPlaybackNotice([], { kind: 'pluginNotResolved', slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'x1', reason: 'r' }, names);
    const b = applyPlaybackNotice(a?.issues ?? [], { kind: 'pluginNotResolved', slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'x2', reason: 'r' }, names);
    expect(b?.toast).toBeNull();
    expect(b?.issues[0]?.code).toBe('x2');
    expect(applyPlaybackNotice(b?.issues ?? [], { kind: 'pluginResolved', slotId: IDS.slotBassSynth, code: 'x1' }, names)?.issues).toHaveLength(1);
    expect(applyPlaybackNotice(b?.issues ?? [], { kind: 'pluginResolved', slotId: IDS.slotBassSynth, code: 'x2' }, names)?.issues).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The sound gate: a window that never opened ends its source
// ---------------------------------------------------------------------------------------------------------------

describe('the sound gate (sound-activity.ts) and the core\'s editor events', () => {
  beforeEach(() => __resetSoundActivityForTesting());
  afterEach(() => __resetSoundActivityForTesting());

  it('pluginEditorClosed ends the window\'s source as before (any reason, childDied and unavailable included)', () => {
    noteSoundCallSent('plugin.showEditor', { trackId: IDS.lead, pluginIndex: 0 }, 0);
    expect(liveSoundSources()).toEqual([`editor:${IDS.lead}:0`]);
    noteSoundEngineEvent('pluginEditorClosed', { trackId: IDS.lead, pluginIndex: 0, reason: 'childDied' }, 1);
    expect(liveSoundSources()).toEqual([]);
  });

  it('pluginEditorUnavailable ends it too (the core sends it after pluginEditorClosed {unavailable})', () => {
    noteSoundCallSent('plugin.showEditor', { trackId: IDS.lead, pluginIndex: 4 }, 0);
    noteSoundEngineEvent('pluginEditorUnavailable', { trackId: IDS.lead, pluginId: SLOT_VERB, pluginIndex: 4, name: 'X', hosting: 'sandbox' }, 1);
    expect(liveSoundSources()).toEqual([]);
    expect(canAnythingSound(1)).toBe(true); // the tail, as for any end
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The session: the events and the notices reach the user on the open core project only
// ---------------------------------------------------------------------------------------------------------------

type Ev = { name: string; params: Record<string, unknown> };
type Step = { method: string; events?: Ev[]; reply: BridgeResult<unknown> };
const ok = (data: unknown): BridgeResult<unknown> => ({ ok: true, data });

const SLOT = 'dddddddd-dddd-4ddd-8ddd-0000000000a1';
const BASS = 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1';
const PID = '0f0e0d0c-0b0a-4909-8807-0000000000c1';

function model(): Json {
  return {
    id: PID,
    name: 'Song',
    tempo: 96,
    meter: { num: 4, den: 4 },
    meta: {},
    data: {},
    decks: [
      {
        id: 'loop-a',
        vcaDb: 0,
        scenes: [
          {
            id: '11111111-1111-4111-8111-0000000000d1',
            name: 'Verse',
            lengthBars: 4,
            meter: { num: 4, den: 4 },
            levelDb: 0,
            muted: false,
            buses: [],
            tracks: [
              {
                id: BASS,
                name: 'Bass',
                role: null,
                busId: null,
                levelDb: 0,
                pan: 0,
                muted: false,
                soloed: false,
                clipId: `${BASS.slice(0, -2)}cc`,
                chain: [{ type: 'external', id: SLOT, enabled: true, format: 'vst3', identifier: 'VST3-Diva-1a2b3c4d-5e6f7a8b', stateRef: null }],
                audioClips: [],
                meta: {},
                data: {},
              },
            ],
            meta: {},
            chords: { locked: false, seed: 0, segments: [] },
            key: null,
            kind: { type: 'scene' },
            data: {},
          },
        ],
      },
    ],
  };
}

class TranscriptEngine implements CoreProjectEngine {
  emit: (e: Ev) => void = () => undefined;
  constructor(private readonly steps: Step[]) {}
  private async answer(method: string): Promise<BridgeResult<unknown>> {
    const next = this.steps.shift();
    if (!next) throw new Error(`unexpected call ${method}`);
    if (next.method !== method) throw new Error(`expected ${next.method}, got ${method}`);
    for (const e of next.events ?? []) this.emit(e);
    return next.reply;
  }
  transportStop(): Promise<BridgeResult<unknown>> {
    return this.answer('transport.stop');
  }
  coreProjectOpen(): Promise<BridgeResult<unknown>> {
    return this.answer('project.open');
  }
  coreProjectNew(): Promise<BridgeResult<unknown>> {
    return this.answer('project.new');
  }
  coreProjectSave(): Promise<BridgeResult<unknown>> {
    return this.answer('project.save');
  }
  coreProjectSaveAs(): Promise<BridgeResult<unknown>> {
    return this.answer('project.saveAs');
  }
  coreProjectClose(): Promise<BridgeResult<unknown>> {
    return this.answer('project.close');
  }
  coreProjectSnapshot(): Promise<BridgeResult<unknown>> {
    return this.answer('project.snapshot');
  }
}

function writePackage(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const project = Buffer.from(JSON.stringify({ id: PID, name: 'Song', tempo: 96 }));
  fs.writeFileSync(path.join(dir, 'project.json'), project);
  const manifest = {
    schema: 'sas-project/1',
    formatVersion: 6,
    generation: 3,
    savedAt: '2026-11-11T10:00:00Z',
    appVersion: '',
    coreVersion: 'test',
    files: { 'project.json': { sha256: createHash('sha256').update(project).digest('hex'), size: project.length } },
    logs: {},
    audio: {},
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

describe('the session tells the editor events and the S-541 notices on the open core project', () => {
  let scratch: string;
  let library: LibraryIndex;
  let toasts: CoreSessionToast[];
  let session: TranscriptEngine;
  const doc = model();

  const notResolved: Ev = { name: 'projectNotice', params: { kind: 'pluginNotResolved', slotId: SLOT, ownerId: BASS, code: 'notInScanRecord', reason: 'Diva (VST3) is not in the scan record; rescan' } };
  const editor = (name: string, extra: Json = {}): Ev => ({ name, params: { trackId: BASS, pluginId: SLOT, pluginIndex: 0, name: 'Diva', hosting: 'sandbox', ...extra } });

  function open(snapshotEvents: Ev[] = []): Promise<unknown> {
    const pkgDir = path.join(scratch, 'Song.sasproject');
    writePackage(pkgDir);
    const real = fs.realpathSync.native(pkgDir);
    session = new TranscriptEngine([
      { method: 'transport.stop', reply: ok({ success: true }) },
      { method: 'project.open', reply: ok({ success: true, path: real, seq: 4, committed: { generation: 3, lastSeq: 4 }, replayed: 0, mode: 'readWrite', stale: {}, notices: [] }) },
      {
        method: 'project.snapshot',
        events: snapshotEvents,
        reply: ok({ seq: 4, committed: { generation: 3, lastSeq: 4 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 }, session: {}, stale: {}, schedule: null, project: doc }),
      },
    ]);
    const listeners: Array<(e: { eventName: string; params: Record<string, unknown> }) => void> = [];
    session.emit = (e): void => listeners.forEach((l) => l({ eventName: e.name, params: e.params }));
    const deps: CoreProjectSessionDeps = {
      client: makeCoreProjectClient(
        () => Promise.resolve(session),
        (listener) => {
          listeners.push(listener);
          return () => undefined;
        }
      ),
      library: () => library,
      cleanupForSwitch: () => Promise.resolve(),
      applyBinding: () => undefined,
      emitSwitched: () => undefined,
      emitProjectLoaded: () => undefined,
      toast: (t) => toasts.push(t),
      defaultProjectsFolder: () => path.join(scratch, 'Music'),
      homeDir: () => path.join(scratch, 'home'),
      now: () => new Date(Date.parse('2026-11-11T12:00:00Z')),
      log: () => undefined,
      warn: () => undefined,
      noticeNames: () => {
        const parsed = parseCoreSnapshot({ seq: 4, committed: { generation: 3, lastSeq: 4 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 }, session: {}, stale: {}, project: doc }, 0);
        return parsed.ok ? noticeNamesOf(parsed.value.project, (s) => defaultSlotName(s)) : null;
      },
    };
    setCoreProjectSessionDeps(deps);
    return openCoreProject({ kind: 'core', path: pkgDir });
  }

  const settle = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  beforeEach(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 's536-session-')));
    fs.mkdirSync(path.join(scratch, 'home'), { recursive: true });
    library = new LibraryIndex(path.join(scratch, 'library.db'));
    toasts = [];
    _resetCoreProjectSessionForTests();
  });
  afterEach(() => {
    _resetCoreProjectSessionForTests();
    library.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('a refused window: closed {unavailable} says nothing, pluginEditorUnavailable names the plugin and the track', async () => {
    await open();
    session.emit(editor('pluginEditorClosed', { reason: 'unavailable' }));
    expect(toasts).toEqual([]);
    session.emit(editor('pluginEditorUnavailable'));
    expect(toasts).toEqual([{ type: 'warning', title: 'Plugin window unavailable', message: '"Diva" on "Bass" couldn\'t open its window.', duration: 6000 }]);
  });

  it('the plugin host died with windows open: one toast for the restart, "reopen the window"', async () => {
    await open();
    session.emit(editor('pluginEditorClosed', { reason: 'childDied' }));
    session.emit(editor('pluginEditorClosed', { reason: 'childDied', pluginId: 'another-slot', name: 'Serum' }));
    expect(toasts).toEqual([]);
    await settle(400);
    expect(toasts).toEqual([
      { type: 'warning', title: 'Plugin windows closed', message: 'The plugin host restarted, so the windows of "Diva" on "Bass" and "Serum" on "Bass" closed; reopen the windows.', duration: 6000 },
    ]);
  });

  it('N5: a gathered restart toast is not told once its project is no longer the open one', async () => {
    await open();
    session.emit(editor('pluginEditorClosed', { reason: 'childDied' }));
    const cur = getCurrentCoreProject();
    if (!cur) throw new Error('no project');
    setCurrentCoreProject({ ...cur, id: 'core:/elsewhere/Other.sasproject' }); // another project adopted meanwhile
    await settle(400);
    expect(toasts).toEqual([]);
  });

  it('the user\'s and the app\'s own closes say nothing', async () => {
    await open();
    for (const reason of ['user', 'hide', 'closeAll', 'unload']) session.emit(editor('pluginEditorClosed', { reason }));
    await settle(300);
    expect(toasts).toEqual([]);
  });

  it('D-418: with no core project open the editor events say nothing (the C++ engine\'s events are never told)', async () => {
    await open();
    _resetCoreProjectSessionForTests();
    session.emit(editor('pluginEditorUnavailable'));
    session.emit(editor('pluginEditorClosed', { reason: 'childDied' }));
    await settle(300);
    expect(toasts).toEqual([]);
  });

  it('a master monitor effect without a window is told once, with the project open and after it closed', async () => {
    await open();
    const event = { name: 'pluginEditorUnavailable', params: { owner: 'masterMonitor', pluginId: 'VST3-1', pluginIndex: 0, name: 'SoundID', hosting: 'sandbox' } };
    const told = { type: 'warning', title: 'Plugin window unavailable', message: '"SoundID" on the master output couldn\'t open its window.', duration: 6000 };
    session.emit(event);
    expect(toasts).toEqual([told]);
    setCurrentCoreProject(null);
    session.emit(event);
    session.emit(editor('pluginEditorUnavailable'));
    expect(toasts).toEqual([told, told]);
  });

  it('S-541: pluginResolved clears the held notice by {slotId, code} with no toast, sent during the open too', async () => {
    await open([notResolved]);
    expect(getCurrentCoreProject()?.playbackIssues?.map((i) => i.key)).toEqual([`pluginNotResolved:${SLOT}`]);
    const told = toasts.length;
    session.emit({ name: 'projectNotice', params: { kind: 'pluginResolved', slotId: SLOT, code: 'notInScanRecord' } });
    expect(getCurrentCoreProject()?.playbackIssues).toEqual([]);
    expect(toasts).toHaveLength(told);
    // resolved in the open's own window (before the snapshot was adopted): applied in order
    _resetCoreProjectSessionForTests();
    toasts = [];
    await open([notResolved, { name: 'projectNotice', params: { kind: 'pluginResolved', slotId: SLOT, code: 'notInScanRecord' } }]);
    expect(getCurrentCoreProject()?.playbackIssues).toEqual([]);
  });

  it('S-541: pluginStateLost is a one-off toast naming the plugin and the track; nothing is held', async () => {
    await open();
    session.emit({ name: 'projectNotice', params: { kind: 'pluginStateLost', slotId: SLOT, reason: 'noAnswer' } });
    flushCorePlaybackEvents();
    expect((coreProjectStatus(getCurrentCoreProject()!).playbackEvents as unknown[])).toMatchObject([{ kind: 'pluginStateLost', count: 1, banner: { title: 'Plugin edit lost' } }]);
    expect(toasts.map((t) => [t.title, t.message])).toEqual([['Plugin edit lost', '"Diva" on "Bass": an unsaved change in its window couldn\'t be kept; it has its last saved settings.']]);
    expect(getCurrentCoreProject()?.playbackIssues ?? []).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// D-418: the legacy path is unchanged
// ---------------------------------------------------------------------------------------------------------------

describe('D-418 legacy pin: with no core project open the editor paths are the C++ engine\'s, unchanged', () => {
  beforeEach(() => {
    IntentLog.resetForTests();
    RunRecorder.resetForTests({ rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s536-runs-')) });
    ToolRegistry.getInstance().clear();
  });
  afterEach(() => ToolRegistry.getInstance().clear());

  it('the registry runs the legacy editor tools, never their core handlers', async () => {
    expect(getCurrentCoreProject()).toBeNull();
    const ran: string[] = [];
    for (const name of ['instrument_open_editor', 'instrument_close_editor', 'fx_open_editor']) {
      ToolRegistry.getInstance().register({
        name,
        description: `${name} (test)`,
        inputSchema: { type: 'object', properties: { track: { type: 'string' }, fx: { type: 'string' } }, required: [] },
        handler: async (): Promise<OperationResult> => {
          ran.push(name);
          return { success: true, action: name, message: 'legacy ran' };
        },
      } as unknown as ToolDefinition);
      const r = await ToolRegistry.getInstance().execute(name, { track: 'Bass', fx: 'reverb' });
      expect([name, r.success, r.message]).toEqual([name, true, 'legacy ran']);
    }
    expect(ran).toEqual(['instrument_open_editor', 'instrument_close_editor', 'fx_open_editor']);
    expect(engine.calls).toEqual([]);
  });

  it('the C++ engine\'s pluginEditorClosed (its shape: no reason) still ends the window\'s sound source', () => {
    __resetSoundActivityForTesting();
    noteSoundCallSent('plugin.showEditor', { trackId: 'engine-track-7', pluginIndex: 1, guardEditorReset: true }, 0);
    noteSoundEngineEvent('pluginEditorClosed', { trackId: 'engine-track-7', pluginIndex: 1, name: 'Serum', hosting: 'sandbox' }, 1);
    expect(liveSoundSources()).toEqual([]);
    __resetSoundActivityForTesting();
  });
});
