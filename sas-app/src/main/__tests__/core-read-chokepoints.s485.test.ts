/**
 * @jest-environment node
 *
 * S-485 (L5 S3; red team mutants M2, M3, M4, M10 and S5): every read chokepoint branch in core mode, through the
 * real handlers and tools, with the engine and the music DB made to throw (a core project must reach neither):
 *   - `project-binding:get-current-project` serves the adapter's DTO;
 *   - `scene:getBars` / `scene:getTimeSignature` read the document;
 *   - `gatherCurrentState` reads the document (and says unreachable when it is not held);
 *   - `sas_inspect_project` reads the document; `sas_inspect_scene` / `_track` / `_project_summary` refuse clearly;
 *   - `requireProjectAsync` answers a core read action from the document and refuses every other action.
 * And with no core project open, the same handlers take their legacy path.
 */
import type { IpcMainInvokeEvent } from 'electron';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const mockHandlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: Handler): void => {
      mockHandlers.set(channel, fn);
    },
    on: (): void => undefined,
  },
  app: { getPath: () => '/tmp', isPackaged: false },
  shell: {},
  BrowserWindow: { fromWebContents: () => null, getAllWindows: () => [] },
}));
jest.mock('../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => {
    throw new Error('the engine was called');
  }),
}));
jest.mock('../ipc-handlers/engine-access', () => ({ getEngineForTransport: jest.fn(async () => ({})) }));
jest.mock('../services/debounced-project-save', () => ({ scheduleProjectSave: jest.fn() }));
jest.mock('../ipc-handlers/track-id-cache', () => ({
  resolveTrackIdToEngineId: jest.fn(async (id: string) => id),
  registerTrackIdMappingIfNeeded: jest.fn(),
}));
jest.mock('../services/playback-rule-engine', () => ({
  getPlaybackRuleEngine: () => ({ getAllDeckStates: () => new Map() }),
}));
jest.mock('../ipc-handlers/loop-bars-sync', () => ({
  syncDeckLoopBarsToScene: jest.fn(),
  resyncSceneTimeSignatureToEngine: jest.fn(async () => undefined),
  setSceneLoopRangeAndSync: jest.fn(async () => ({ success: true })),
}));
jest.mock('../services/scene-loop-range-service', () => ({
  getSceneLoopRangeService: () => ({ clampToBars: () => ({ changed: false, range: null }), getMany: () => ({}) }),
}));
const mockGetSceneBars = jest.fn(() => ({ success: true, bars: 99 }));
const mockGetSceneTimeSignature = jest.fn(() => ({ success: true, timeSignature: '9/8' }));
jest.mock('../services/scene-service', () => ({
  getSceneBars: (...a: unknown[]) => mockGetSceneBars(...(a as [])),
  getSceneTimeSignature: (...a: unknown[]) => mockGetSceneTimeSignature(...(a as [])),
  setSceneBars: jest.fn(),
  setSceneTimeSignature: jest.fn(),
  dbSceneIdFromAnyId: jest.fn(),
}));
const mockLegacy = {
  getCurrentProject: jest.fn((): unknown => null),
  getCurrentProjectWithFallback: jest.fn((): unknown => null),
  listScenesInCurrentProject: jest.fn(() => []),
};
jest.mock('../../music-engine/services/project-binding-service', () => ({ projectBindingService: mockLegacy }));

import { describe, it, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';
import { runExclusiveProjectTransition } from '../services/project-transition-guard';
import { makeCoreIntentClient } from '../services/core-intents';
import { FakeCore } from '../services/__tests__/fixtures/core-s4-fake-core';
import { registerSceneHandlers } from '../ipc-handlers/scene';
import { CORE_IPC_REFUSAL_LOG_INTERVAL_MS, coreIpcRefusal, installIpcProjectWriteGate, logCoreIpcRefusal, shouldGateIpcChannel, type IpcHandleRegistrar } from '../services/project-write-gate';
import { registerProjectBindingHandlers } from '../handlers/project-binding';
import { gatherCurrentState } from '../services/prerequisite-graph';
import { requireActiveSceneAsync, requireProjectAsync } from '../tools/lib/prerequisites';
import { sas_inspect_project, sas_inspect_scene, sas_inspect_track } from '../tools/inspect-tools';
import { ToolRegistry } from '../services/tool-registry';
import { CORE_TOOL_HANDLERS } from '../tools/core/core-tool-handlers';
import { DomainEventBus } from '../services/domain-event-bus';
import { setCurrentCoreProject, updateCurrentCoreProject, type CoreProjectState } from '../services/core-project-state';
import { coreDocumentStoreFor, _resetCoreDocumentRuntimeForTests } from '../services/core-document-runtime';
import type { CoreProjectClient } from '../services/core-project-client';
import { IDS, PACKAGE_PATH, PROJECT_REF_ID, snapshot } from '../services/__tests__/fixtures/core-s3-transcripts';

const EVENT = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const h = mockHandlers.get(channel);
  if (!h) throw new Error(`no handler for ${channel}`);
  return Promise.resolve(h(EVENT, ...args));
}

const STATE: CoreProjectState = {
  id: PROJECT_REF_ID,
  path: PACKAGE_PATH,
  uuid: IDS.project,
  name: 'Song',
  tempo: 120,
  mode: 'readWrite',
  readOnly: false,
  readOnlyWhy: null,
  seq: 3,
  committed: { generation: 1, lastSeq: 3 },
  notices: [],
  openedAt: 0,
};

const NO_CLIENT: CoreProjectClient = {
  stopTransport: () => Promise.resolve(),
  open: () => Promise.reject(new Error('unused')),
  create: () => Promise.reject(new Error('unused')),
  save: () => Promise.reject(new Error('unused')),
  saveAs: () => Promise.reject(new Error('unused')),
  close: () => Promise.reject(new Error('unused')),
  snapshotHead: () => Promise.reject(new Error('unused')),
  onEvent: () => () => undefined,
};

function openCore(): void {
  _resetCoreDocumentRuntimeForTests(() => undefined);
  expect(coreDocumentStoreFor(NO_CLIENT).reset(snapshot({ seq: 3 }), PROJECT_REF_ID).ok).toBe(true);
  setCurrentCoreProject(STATE);
}

beforeAll(() => {
  // Trial 1 r3: through the IPC write gate, as main installs it before any handler registers (index.ts).
  installIpcProjectWriteGate((jest.requireMock('electron') as { ipcMain: IpcHandleRegistrar }).ipcMain);
  registerSceneHandlers();
  registerProjectBindingHandlers();
  const registry = ToolRegistry.getInstance();
  if (!registry.has('sas_inspect_project')) registry.register(sas_inspect_project);
});

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  setCurrentCoreProject(null);
  _resetCoreDocumentRuntimeForTests(null);
});

describe('core mode: the IPC read chokepoints (M2, M3, S5)', () => {
  it('get-current-project serves the document, never the legacy binding', async () => {
    openCore();
    const r = await invoke('project-binding:get-current-project');
    expect(r).toMatchObject({ success: true, project: { id: PROJECT_REF_ID, kind: 'core', guid: IDS.project } });
    expect(mockLegacy.getCurrentProjectWithFallback).not.toHaveBeenCalled();
  });

  it('get-current-project with the document not held says so (still not the DB)', async () => {
    _resetCoreDocumentRuntimeForTests(() => undefined);
    setCurrentCoreProject(STATE);
    expect(await invoke('project-binding:get-current-project')).toEqual({ success: false, message: 'The project document is not loaded yet.' });
    expect(mockLegacy.getCurrentProjectWithFallback).not.toHaveBeenCalled();
  });

  it('scene:getBars and scene:getTimeSignature read the document', async () => {
    openCore();
    expect(await invoke('scene:getBars', IDS.chorus)).toEqual({ success: true, bars: 8 });
    expect(await invoke('scene:getTimeSignature', IDS.chorus)).toEqual({ success: true, timeSignature: '3/4' });
    expect(mockGetSceneBars).not.toHaveBeenCalled();
    expect(mockGetSceneTimeSignature).not.toHaveBeenCalled();
  });
});

describe('Trial 1 r4: the contract apply on a core project (through the IPC gate, the real handlers)', () => {
  const handlers = (): Record<string, (p: Record<string, unknown>) => Promise<unknown>> =>
    CORE_TOOL_HANDLERS as unknown as Record<string, (p: Record<string, unknown>) => Promise<unknown>>;

  it('every channel the renderer calls after contract-prompt:generate passes the gate on a core project', () => {
    openCore();
    for (const ch of [
      'project-binding:save-tempo',
      'deck:setGlobalBPM',
      'project-binding:save-scene-chord-progression',
      'project-binding:save-scene-genre',
      'loop-project:update-scene-display-name',
      'scene:setBars',
      'scene:setTimeSignature',
    ]) {
      expect(shouldGateIpcChannel(ch)).toBe(true);
      expect(coreIpcRefusal(ch)).toBeNull();
    }
    // the plugin-internal ones are not gated: their handlers fork themselves (below)
    for (const ch of ['project-binding:save-scene-contract-prompt', 'project-binding:save-scene-extraction-audit', 'project-binding:update-scene-generation-status']) {
      expect(shouldGateIpcChannel(ch)).toBe(false);
    }
  });

  it('save-tempo: the legacy BPM lock on the document (3 scenes incl. a transition: locked, the legacy reply), never the DB', async () => {
    openCore();
    const tempo = jest.spyOn(handlers(), 'dsl_set_tempo').mockResolvedValue({ success: true, action: 'transport_set_tempo', message: 'ok', changes: { bpm: 118 } });
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await invoke('project-binding:save-tempo', 118, PROJECT_REF_ID)).toMatchObject({
        success: false,
        bpmLocked: true,
        error: 'BPM is locked with 3 scenes and 1 transition',
        lockStatus: { isLocked: true, sceneCount: 3, transitionCount: 1 },
      });
      expect(tempo).not.toHaveBeenCalled();
    } finally {
      tempo.mockRestore();
      log.mockRestore();
    }
  });

  it('contract prompt fails closed without retry epoch; generation status is not stored and audit goes to core', async () => {
    openCore();
    expect(await invoke('project-binding:save-scene-contract-prompt', IDS.verse, 'funky breaks')).toMatchObject({ success: false, errorCode: 'CONTRACT_PROMPT_UNAVAILABLE' });
    expect(await invoke('project-binding:update-scene-generation-status', IDS.verse, 'success', null)).toMatchObject({ success: true, stored: false });
    const ipc = jest.requireActual('../services/core-scene-ipc') as typeof import('../services/core-scene-ipc');
    const audit = jest.spyOn(ipc, 'coreSaveSceneExtractionAudit').mockResolvedValue({ success: true, sceneId: IDS.verse, coreSeq: 4 });
    try {
      expect(await invoke('project-binding:save-scene-extraction-audit', IDS.verse, { key: 'E minor', progression: null, bpm: '118', genre: 'Funk' })).toMatchObject({ success: true });
      expect(audit).toHaveBeenCalledWith(IDS.verse, { key: 'E minor', progression: null, bpm: '118', genre: 'Funk' });
    } finally {
      audit.mockRestore();
    }
  });

  it('D-452: the REAL plugin-internal writers registered through the gate never reach the music DB on a core project', async () => {
    openCore();
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      // #601: save-track-midi / save-track-preset-state had no caller and are gone; create-track-with-preset stays guarded
      expect(await invoke('project-binding:create-track-with-preset', { name: 'Lead' })).toMatchObject({ success: true, skipped: true, coreProject: true });
    } finally {
      log.mockRestore();
    }
  });

  it('a refused channel is logged (once per 10 s), never silent', () => {
    openCore();
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // S-600: deck:setBPM (the example here before) is core-aware now; a DB-writing channel is still refused
      const refusal = coreIpcRefusal('arrangement:normalizeKickLevels');
      expect(refusal).not.toBeNull();
      expect(logCoreIpcRefusal('arrangement:normalizeKickLevels', refusal!, 1_000)).toBe(true);
      expect(logCoreIpcRefusal('arrangement:normalizeKickLevels', refusal!, 2_000)).toBe(false);
      expect(logCoreIpcRefusal('arrangement:normalizeKickLevels', refusal!, 1_000 + CORE_IPC_REFUSAL_LOG_INTERVAL_MS)).toBe(true);
      expect(warn.mock.calls[0]?.[0]).toMatch(/arrangement:normalizeKickLevels refused on a core project: unsupported_in_core_project/);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('Trial 1 r2: scene:setBars / scene:setTimeSignature on a core project run the core handlers', () => {
  describe.each<[string, string, string | number, string]>([
    ['scene:setBars', 'scene_set_bars', 16, 'scene:bars-changed'],
    ['scene:setTimeSignature', 'scene_set_time_signature', '3/4', 'scene:time-signature-changed'],
  ])('%s opening ownership', (channel, action, value, eventType) => {
    it.each(['wait', 'rebind', 'epoch', 'import', 'tool', 'accepted', 'late-epoch', 'stable'])('checks ownership at %s', async stage => {
      openCore();
      const reopen = () => setCurrentCoreProject(stage === 'rebind' ? { ...STATE } : { ...STATE, openedAt: 5, openEpoch: 'next' });
      const handlers = CORE_TOOL_HANDLERS as Record<string, (p: Record<string, unknown>) => Promise<unknown>>;
      const fake = new FakeCore();
      fake.publishEvents = false;
      const client = makeCoreIntentClient(async () => {
        if (stage === 'tool') reopen();
        return fake;
      });
      const tool = jest.spyOn(handlers, action).mockImplementation(async () => {
        const result = await client.submit(channel === 'scene:setBars'
          ? { command: 'scene.setLength', params: { sceneId: IDS.verse, bars: value } }
          : { command: 'scene.setMeter', params: { sceneId: IDS.verse, num: 3, den: 4 } }, { actor: 'app' });
        if (!result.ok) return { success: false, action, message: result.error };
        if (stage === 'accepted') reopen();
        if (stage === 'late-epoch') updateCurrentCoreProject({ openEpoch: 'next' });
        return { success: true, action, message: 'ok', changes: { sceneId: IDS.verse } };
      });
      const emitted: string[] = [];
      const off = DomainEventBus.getInstance().subscribeAll(e => { if (e.type === eventType) emitted.push(e.type); });
      try {
        let release!: () => void;
        const hold = stage === 'epoch' || stage === 'wait' || stage === 'rebind' || stage === 'stable';
        const opening = hold ? runExclusiveProjectTransition('open-file', 'synthetic', () =>
          new Promise<void>(resolve => { release = resolve; })) : undefined;
        const reply = invoke(channel, IDS.verse, value);
        if (stage === 'import' || stage === 'wait' || stage === 'rebind') reopen();
        if (stage === 'epoch') updateCurrentCoreProject({ openEpoch: 'next' });
        if (hold) release();
        await opening;
        const accepted = stage === 'late-epoch' || stage === 'stable' || stage === 'accepted';
        expect(await reply).toMatchObject({ success: accepted });
        expect(fake.submits()).toHaveLength(accepted ? 1 : 0);
        expect(tool).toHaveBeenCalledTimes(accepted || stage === 'tool' ? 1 : 0);
        expect(emitted).toEqual(stage === 'stable' ? [eventType] : []);
      } finally {
        off();
        tool.mockRestore();
      }
    });
  });

  it('r3: both channels are GATED, and the gate lets them through on a core project (they were refused before)', () => {
    openCore();
    expect(shouldGateIpcChannel('scene:setBars')).toBe(true);
    expect(shouldGateIpcChannel('scene:setTimeSignature')).toBe(true);
    expect(coreIpcRefusal('scene:setBars')).toBeNull();
    expect(coreIpcRefusal('scene:setTimeSignature')).toBeNull();
  });

  it('core: the core handlers with the scene, never the music-DB bodies; the legacy reply shape; one event each', async () => {
    openCore();
    const handlers = CORE_TOOL_HANDLERS as Record<string, (p: Record<string, unknown>) => Promise<unknown>>;
    const bars = jest.spyOn(handlers, 'scene_set_bars').mockResolvedValue({ success: true, action: 'scene_set_bars', message: 'ok', changes: { sceneId: IDS.verse, barLength: 16, previous: 4 } });
    const meter = jest
      .spyOn(handlers, 'scene_set_time_signature')
      .mockResolvedValue({ success: true, action: 'scene_set_time_signature', message: 'ok', changes: { sceneId: IDS.verse, timeSignature: '3/4' } });
    const emitted: string[] = [];
    const off = DomainEventBus.getInstance().subscribeAll((e) => {
      emitted.push(e.type);
    });
    try {
      // Verse holds chords, so a new length and a new meter both clear them (as the legacy bodies report)
      expect(await invoke('scene:setBars', IDS.verse, 16)).toEqual({ success: true, bars: 16, chordProgressionCleared: true });
      expect(await invoke('scene:setTimeSignature', IDS.verse, '3/4')).toEqual({ success: true, timeSignature: '3/4', chordProgressionCleared: true });
      // Chorus holds no chords: nothing to clear
      expect(await invoke('scene:setBars', IDS.chorus, 16)).toEqual({ success: true, bars: 16, chordProgressionCleared: false });
      expect(bars).toHaveBeenCalledWith({ sceneId: IDS.verse, barLength: 16 });
      expect(meter).toHaveBeenCalledWith({ sceneId: IDS.verse, timeSignature: '3/4' });
      const svc = jest.requireMock('../services/scene-service') as { setSceneBars: jest.Mock; setSceneTimeSignature: jest.Mock };
      expect(svc.setSceneBars).not.toHaveBeenCalled();
      expect(svc.setSceneTimeSignature).not.toHaveBeenCalled();
      expect(emitted.filter((t) => t === 'scene:bars-changed' || t === 'scene:time-signature-changed')).toEqual(['scene:bars-changed', 'scene:time-signature-changed', 'scene:bars-changed']);
    } finally {
      off();
      bars.mockRestore();
      meter.mockRestore();
    }
  });

  it('no core project: the legacy bodies run (the legacy engine unchanged)', async () => {
    const svc = jest.requireMock('../services/scene-service') as { setSceneBars: jest.Mock; setSceneTimeSignature: jest.Mock };
    svc.setSceneBars.mockReturnValueOnce({ success: false, error: 'No active project', reason: 'no_project' });
    const handlers = CORE_TOOL_HANDLERS as Record<string, (p: Record<string, unknown>) => Promise<unknown>>;
    const bars = jest.spyOn(handlers, 'scene_set_bars');
    try {
      expect(await invoke('scene:setBars', 's', 8)).toEqual({ success: false, error: 'No active project', reason: 'no_project' });
      expect(svc.setSceneBars).toHaveBeenCalledWith('s', 8);
      expect(bars).not.toHaveBeenCalled();
    } finally {
      bars.mockRestore();
    }
  });
});

describe('core mode: the tool-side reads (M4, M10, S5)', () => {
  it('gatherCurrentState reads the document', async () => {
    openCore();
    const s = await gatherCurrentState();
    expect(s.engineReachable).toBe(true);
    expect(s.boundProject).toEqual({ id: PROJECT_REF_ID, name: 'Song', activeSceneId: IDS.verse });
    expect(s.scenes).toHaveLength(3);
    expect(s.tracks?.map((t) => t.name)).toEqual(['Bass', 'Drums', 'Synth Lead', 'Synth Lead 2', 'Pad']);
  });

  it('gatherCurrentState with the document not held: unreachable, the project still named', async () => {
    _resetCoreDocumentRuntimeForTests(() => undefined);
    setCurrentCoreProject(STATE);
    const s = await gatherCurrentState();
    expect(s.engineReachable).toBe(false);
    expect(s.scenes).toBeNull();
    expect(s.boundProject).toEqual({ id: PROJECT_REF_ID, name: 'Song', activeSceneId: null });
  });

  it('sas_inspect_project reads the document, every field from one document', async () => {
    openCore();
    const r = await sas_inspect_project.handler({});
    expect(r).toMatchObject({
      success: true,
      changes: {
        project: { id: PROJECT_REF_ID, name: 'Song', activeSceneId: IDS.verse, kind: 'core', seq: 3 },
        musical_context: { key: 'C major', bpm: 120 },
        history: [],
      },
    });
    expect((r.changes as { tracks: unknown[] }).tracks).toHaveLength(5);
  });

  it('sas_inspect_scene, _track and _project_summary refuse clearly on a core project', async () => {
    openCore();
    const { sas_inspect_project_summary } = await import('../tools/inspect-tools');
    for (const [tool, params] of [
      [sas_inspect_scene, {}],
      [sas_inspect_track, { trackId: 'bass' }],
      [sas_inspect_project_summary, {}],
    ] as const) {
      const r = await tool.handler(params);
      expect(r).toMatchObject({ success: false, error: 'unsupported_in_core_project', remediation: { retryable: false } });
    }
  });

  it('requireProjectAsync: a core read action gets the project; any other action is refused', async () => {
    openCore();
    expect(await requireProjectAsync('sas_inspect_project')).toEqual({
      ok: true,
      project: { id: PROJECT_REF_ID, name: 'Song', activeSceneId: IDS.verse },
    });
    expect(await requireActiveSceneAsync('sas_inspect_project')).toMatchObject({ ok: true, sceneId: IDS.verse });
    const refused = await requireProjectAsync('dsl_track_create');
    expect(refused).toMatchObject({ ok: false, errorResult: { error: 'unsupported_in_core_project' } });
    expect(mockLegacy.getCurrentProject).not.toHaveBeenCalled();
  });
});

describe('flag off (no core project): the legacy paths run', () => {
  it('get-current-project and the scene reads go to the legacy services', async () => {
    _resetCoreDocumentRuntimeForTests(null);
    expect(await invoke('project-binding:get-current-project')).toEqual({ success: false, message: 'No project currently bound' });
    // S-591C: no legacy project is ever bound (D-672): the handler answers without asking the binding store.
    expect(mockLegacy.getCurrentProjectWithFallback).not.toHaveBeenCalled();
    expect(await invoke('scene:getBars', 's')).toEqual({ success: true, bars: 99 });
    expect(await invoke('scene:getTimeSignature', 's')).toEqual({ success: true, timeSignature: '9/8' });
    const refused = await requireProjectAsync('dsl_track_create');
    expect(refused).toMatchObject({ ok: false, errorResult: { error: 'No project bound' } });
  });
});
