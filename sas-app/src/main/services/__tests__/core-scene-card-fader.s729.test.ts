/**
 * @jest-environment node
 *
 * S-729: dragging a scene card's level fader on a core project. Before, the project write gate refused every
 * `scene:setLevel` tick on a core project (`unsupported_in_core_project`: the channel was not core-aware), so the card
 * sent nothing, and `scene:getLevels` answered the music DB (no levels for a core song), so the card showed 0 dB.
 * Over the REAL gate (installIpcProjectWriteGate on the IPC registrar), the real scene IPC handlers, the real registry
 * and the real core handler of `scene_set_level`, on the S6 fake core:
 *   - a drag gives `mix.setLevel` sends on the scene strip, coalesced as the panel faders' ticks are (only the latest
 *     value per lane), one D26 gesture `ui:scene:<id>:<drag>` per drag, one undo step per drag;
 *   - an API / agent set mid-drag ends the drag (R4); the API door still gives exactly one mix.setLevel (headless parity);
 *   - every send is allowed by the trial guard's EDIT MODE (a mix write on a scene strip of the open document);
 *   - `scene:getLevels` answers the document's levels;
 *   - with no core project the legacy handler runs, uncoalesced.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: (): unknown[] => [], fromWebContents: (): null => null },
  app: { getPath: (): string => '/tmp/sas-test', on: jest.fn(), once: jest.fn(), isPackaged: false },
}));
jest.mock('electron-store', () => ({
  __esModule: true,
  default: function MockStore(): { get: () => undefined; set: () => void; delete: () => void } {
    return { get: (): undefined => undefined, set: (): void => undefined, delete: (): void => undefined };
  },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []), on: jest.fn() },
}));
jest.mock('../scene-level-service', () => ({
  getSceneLevelService: (): never => {
    throw new Error('the legacy scene-level service was used on a core project');
  },
}));
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import { ipcMain } from 'electron';
import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { installFakeCoreS6, uninstallFakeCoreS6, FakeCoreS6 } from './fixtures/core-s6-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';
import { _setCoreEditFollowForTests } from '../core-arrangement-store';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreScene } from '../core-document';
import { installIpcProjectWriteGate, coreIpcRefusal, type IpcHandleRegistrar } from '../project-write-gate';
import { _resetFaderCoalescerForTests, _faderLaneCountForTests, FADER_GESTURE_IDLE_MS } from '../core-fader-coalescer';
import { classifyCoreMethod, type TrialAllowConfig, type TrialEditContext, type TrialStripKind } from '../trial-core-guards';
import { scene_set_level } from '../../tools/scene-level-tools';
import { arrangementEditTools } from '../../tools/arrangement-edit-tools';
import { arrangementKickTools } from '../../tools/arrangement-kick-tools';
import { registerSceneHandlers } from '../../ipc-handlers/scene';
import { makeDomainEvent } from '../../../shared/types/domain-events';
import { newPageUndoStep } from '../../../shared/utils/page-undo-step';

// Edit mode is refused on Windows (trial-core-guards.windows.test.ts): its own rules run here as on macOS.
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => { Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' }); });
afterAll(() => { Object.defineProperty(process, 'platform', realPlatform); });

let fake: FakeCoreS6;
let clock = 0;
const registry = ToolRegistry.getInstance();
type Reply = { success: boolean; levelDb?: number; error?: string };
const ipc = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return Promise.resolve(fn({ sender: { id: 1 } }, ...args));
};
const tick = (sceneId: string, levelDb: number): Promise<Reply> => ipc('scene:setLevel', sceneId, levelDb) as Promise<Reply>;
const levelSends = (): Array<Record<string, unknown>> =>
  (fake.submits() as Array<Record<string, unknown>>).filter((s) => s.command === 'mix.setLevel');
const groups = (): unknown[] => levelSends().map((s) => s.group);
const sceneLevel = (id: string): number | undefined => findCoreScene(activeCoreDocument()!.doc.project, id)?.scene.levelDb;
/** A drag: ticks `gapMs` apart (the coalescer's and the core's clocks move together), each awaited. */
async function drag(sceneId: string, values: number[], gapMs = 400): Promise<void> {
  for (const v of values) {
    await tick(sceneId, v);
    clock += gapMs;
    fake.now += gapMs;
  }
}

beforeAll(() => {
  // The app's order (main/index.ts): the gate wraps the registrar before any handler registers.
  installIpcProjectWriteGate(ipcMain as unknown as IpcHandleRegistrar);
  registerSceneHandlers();
});

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry.clear();
  registry.registerAll([scene_set_level, ...arrangementEditTools, ...arrangementKickTools]);
  fake = installFakeCoreS6(new FakeCoreS6());
  _setCoreEditFollowForTests(async () => 'not-playing');
  clock = 1_000_000;
  _resetFaderCoalescerForTests(() => clock);
});

afterEach(() => {
  _setCoreEditFollowForTests(null);
  _resetFaderCoalescerForTests(null);
  uninstallFakeCoreS6();
  registry.clear();
  jest.restoreAllMocks();
});

describe('S-729: the scene card fader on a core project, through the project write gate', () => {
  it('the gate lets scene:setLevel through on a core project (it refused it: the card sent nothing)', async () => {
    expect(coreIpcRefusal('scene:setLevel')).toBeNull();
    const r = await tick(IDS.verse, -4.5);
    expect(r).toEqual({ success: true, levelDb: -4.5 });
    expect(levelSends()).toHaveLength(1);
    expect(levelSends()[0]).toMatchObject({ command: 'mix.setLevel', params: { strip: IDS.verse, levelDb: -4.5 } });
    expect(Object.keys(levelSends()[0]?.params as Record<string, unknown>).sort()).toEqual(['levelDb', 'strip']);
    expect(sceneLevel(IDS.verse)).toBe(-4.5);
  });

  it('every value of one press carries the step the page named, however long it rests; another shape is refused', async () => {
    const step = newPageUndoStep();
    for (const v of [-1, -2, -3]) {
      expect(await ipc('scene:setLevel', IDS.verse, v, step)).toMatchObject({ success: true });
      clock += 10_000;
      fake.now += 10_000;
    }
    expect(groups()).toEqual([step, step, step]);
    expect(await ipc('scene:setLevel', IDS.verse, -4, 'plan:run-1')).toMatchObject({ success: false });
    expect(levelSends()).toHaveLength(3);
  });

  it('a read-only document still refuses the tick at the gate; nothing is sent', async () => {
    uninstallFakeCoreS6();
    fake = installFakeCoreS6(new FakeCoreS6(), { readOnly: true, readOnlyWhy: 'a newer format' });
    const r = (await tick(IDS.verse, -2)) as Reply & { errorCode?: string };
    expect(r.success).toBe(false);
    expect(r.errorCode).toBe('read_only_project');
    expect(levelSends()).toHaveLength(0);
  });

  it('a burst of ticks sends only the latest value; every caller gets that answer; no lane is left behind', async () => {
    const replies = await Promise.all([-1, -2, -3, -4, -5.5].map((v) => tick(IDS.chorus, v)));
    expect(replies).toEqual(Array(5).fill({ success: true, levelDb: -5.5 }));
    expect(levelSends()).toHaveLength(1);
    expect((levelSends()[0]?.params as { levelDb: number }).levelDb).toBe(-5.5);
    expect(sceneLevel(IDS.chorus)).toBe(-5.5);
    expect(_faderLaneCountForTests()).toBe(0);
  });

  it('S1: a tick whose send comes after another core project opened is refused there; nothing reaches either project', async () => {
    const pending = tick(IDS.chorus, -3);
    const first = fake;
    uninstallFakeCoreS6();
    fake = installFakeCoreS6(new FakeCoreS6(), { id: 'core:/private/tmp/s729/Other.sasproject' });
    const r = await pending;
    expect(r.success).toBe(false);
    expect(r.error).toContain('The project changed');
    expect(first.submits()).toHaveLength(0);
    expect(fake.submits()).toHaveLength(0);
  });

  it('one drag is one D26 gesture and one undo step; a drag after the idle gap is a new gesture', async () => {
    await drag(IDS.chorus, [-1, -2, -3]);
    clock += FADER_GESTURE_IDLE_MS + 500;
    fake.now += FADER_GESTURE_IDLE_MS + 500;
    await drag(IDS.chorus, [-6, -7]);
    const g = groups();
    expect(g).toHaveLength(5);
    expect(new Set(g.slice(0, 3)).size).toBe(1);
    expect(new Set(g.slice(3)).size).toBe(1);
    expect(g[0]).not.toBe(g[3]);
    expect(String(g[0])).toMatch(new RegExp(`^ui:scene:${IDS.chorus}:`));
    const undo2 = await fake.coreIntentStep(true, { actor: 'app' });
    expect((undo2.data as { steps?: number[] }).steps).toHaveLength(2);
    const undo1 = await fake.coreIntentStep(true, { actor: 'app' });
    expect((undo1.data as { steps?: number[] }).steps).toHaveLength(3);
    // another scene's fader is its own gesture
    await tick(IDS.verse, -1);
    expect(String(groups().at(-1))).toMatch(new RegExp(`^ui:scene:${IDS.verse}:`));
  });

  it('R4: an API set mid-drag is its own step and ends the drag (the next tick is a new gesture)', async () => {
    await drag(IDS.chorus, [-1], 200);
    expect((await registry.execute('scene_set_level', { scene: 'Chorus', levelDb: -9 }, { provenance: 'agent' })).success).toBe(true);
    clock += 200;
    fake.now += 200;
    await drag(IDS.chorus, [-2], 200);
    expect((await registry.execute('arrangement_set_scene_gain', { scene: 'Chorus', gainDb: -8 }, { provenance: 'agent' })).success).toBe(true);
    await drag(IDS.chorus, [-3], 200);
    const [card1, api1, card2, api2, card3] = groups();
    for (const c of [card1, card2, card3]) expect(String(c)).toMatch(/^ui:scene:/);
    for (const a of [api1, api2]) expect(String(a)).not.toMatch(/^ui:scene:/);
    expect(new Set([card1, card2, card3]).size).toBe(3);
  });

  it('the card send and the API door give the same single core request (headless parity)', async () => {
    expect((await registry.execute('scene_set_level', { scene: 'Verse', levelDb: -3 }, { provenance: 'agent' })).success).toBe(true);
    expect((await registry.execute('scene_set_level', { scene: 'Verse', levelDb: 0 }, { provenance: 'agent' })).success).toBe(true);
    await tick(IDS.verse, -3);
    const [api, , card] = levelSends();
    expect(levelSends()).toHaveLength(3);
    expect(card?.command).toBe(api?.command);
    expect(card?.params).toEqual(api?.params);
  });

  it('the trial guard\'s edit mode allows every send (a mix.setLevel on a scene strip of the open document)', async () => {
    await drag(IDS.chorus, [-1, -2]);
    await tick(IDS.verse, 2);
    const stripKind = (id: string): TrialStripKind | null => {
      for (const deck of activeCoreDocument()!.doc.project.decks) {
        for (const scene of deck.scenes) {
          if (scene.id === id) return 'scene';
          if (scene.buses.some((b) => b.id === id)) return 'bus';
          if (scene.tracks.some((t) => t.id === id)) return 'track';
        }
      }
      return null;
    };
    const pkg = '/private/tmp/s729/Song.sasproject';
    const cfg: TrialAllowConfig = { extras: new Set(), unfreezeTrackId: null, edit: { mode: 'mix', packagePaths: new Set([pkg]), packagePath: pkg, protectedRoots: [] } };
    const ctx: TrialEditContext = { stripKind, openPath: pkg, realpath: (p: string): string => p };
    const sends = fake.submits() as Array<Record<string, unknown>>;
    expect(sends).toHaveLength(3);
    for (const s of sends) {
      const v = classifyCoreMethod('intent.submit', s, cfg, new Map(), ctx);
      expect(v).toMatchObject({ allow: true, edit: 'mix' });
    }
    // and without edit mode the same send is refused (the allowlist alone admits no mix write)
    expect(classifyCoreMethod('intent.submit', sends[0]!, { extras: new Set(), unfreezeTrackId: null }, new Map(), ctx).allow).toBe(false);
  });

  it('scene:getLevels answers the document\'s scene levels (never the music DB), and follows a drag', async () => {
    const before = (await ipc('scene:getLevels')) as { success: boolean; supported?: string; levels?: Record<string, number> };
    expect(before).toMatchObject({ success: true, supported: 'yes', legacy: {} });
    await tick(IDS.chorus, -3);
    const after = (await ipc('scene:getLevels')) as { levels: Record<string, number>; gains: Record<string, { gainDb: number; source: string }> };
    expect(after.levels[IDS.chorus]).toBe(-3);
    expect(after.gains[IDS.chorus]).toEqual({ gainDb: -3, source: 'manual' });
  });
});

describe('S-729: v1 (no core project) is unchanged', () => {
  it('scene:setLevel runs the scene_set_level tool once per tick (no coalescing, no core request)', async () => {
    uninstallFakeCoreS6();
    const legacy = jest.fn(async (params: Record<string, unknown>) => ({ success: true, action: 'scene_set_level', message: 'ok', changes: { levelDb: params.levelDb }, events: [makeDomainEvent('scene:level-changed', { sceneId: 'scene-a', levelDb: params.levelDb as number })] }));
    registry.clear();
    registry.register({ ...scene_set_level, handler: legacy } as typeof scene_set_level);
    const replies = await Promise.all([tick('scene-a', -1), tick('scene-a', -2)]);
    expect(legacy).toHaveBeenCalledTimes(2);
    expect(legacy.mock.calls.map((c) => c[0].levelDb)).toEqual([-1, -2]);
    expect(replies).toEqual([{ success: true, levelDb: -1 }, { success: true, levelDb: -2 }]);
    expect(_faderLaneCountForTests()).toBe(0);
    expect(fake.submits()).toHaveLength(0);
  });
});

describe('S-729 red team: the card sends through the REAL engine-client request writer in trial edit mode', () => {
  // The fake core records the exact params the app hands the engine client; replay them through a real
  // EngineClient writer (fake socket) with the trial allowlist + edit mode on, as trial-core-guards-wire.s704 does.
  const fsx = jest.requireActual('fs') as typeof import('fs');
  const osx = jest.requireActual('os') as typeof import('os');
  const pathx = jest.requireActual('path') as typeof import('path');
  const ENVS = ['SAS_TRIAL_CORE_METHOD_ALLOW', 'SAS_TRIAL_CORE_EDIT_ALLOW', 'SAS_TRIAL_CORE_EDIT_PACKAGE'];
  let dir = '';
  afterEach(() => {
    for (const e of ENVS) delete process.env[e];
    if (dir) fsx.rmSync(dir, { recursive: true, force: true });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../trial-core-guards')._resetTrialCoreGuardsForTests();
  });

  async function replay(edit: boolean): Promise<{ written: string[]; refused: number }> {
    dir = fsx.realpathSync(fsx.mkdtempSync(pathx.join(osx.tmpdir(), 's729-rt-')));
    const pkg = pathx.join(dir, 'Song.sasproject');
    fsx.mkdirSync(pkg);
    process.env.SAS_TRIAL_CORE_METHOD_ALLOW = '1';
    if (edit) {
      process.env.SAS_TRIAL_CORE_EDIT_ALLOW = 'mix';
      process.env.SAS_TRIAL_CORE_EDIT_PACKAGE = pkg;
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const guards = require('../trial-core-guards') as typeof import('../trial-core-guards');
    guards._resetTrialCoreGuardsForTests();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const peer = require('../../../audio-engine/engine-peer-kind') as typeof import('../../../audio-engine/engine-peer-kind');
    peer.__resetEnginePeerKindsForTesting();
    peer.noteEnginePeerKind(41729, 'core');
    const { EngineClient } = jest.requireActual('../../../audio-engine/engine-client') as typeof import('../../../audio-engine/engine-client');
    const written: string[] = [];
    const e = new EngineClient({ enginePort: 41729 });
    Object.assign(e as unknown as Record<string, unknown>, {
      socket: { write: (d: string): boolean => (written.push((JSON.parse(d) as { method: string }).method), true), once: (): void => undefined },
      connected: true,
    });
    const w = e as unknown as { sendRequestUnmarked(m: string, p: Record<string, unknown>, t: number): Promise<{ error?: { data?: { errorCode?: string } } }> };
    let refused = 0;
    for (const s of fake.submits() as Array<Record<string, unknown>>) {
      const r = await Promise.race([w.sendRequestUnmarked('intent.submit', s, 50), new Promise<null>((res) => setTimeout(() => res(null), 20))]);
      if (r && r.error?.data?.errorCode === guards.TRIAL_METHOD_REFUSED) refused += 1;
    }
    peer.__resetEnginePeerKindsForTesting();
    return { written, refused };
  }

  it('edit mode on: every card send of a drag is written to the socket', async () => {
    await drag(IDS.chorus, [-1, -2]);
    await tick(IDS.verse, 2);
    expect(levelSends()).toHaveLength(3);
    const r = await replay(true);
    expect(r.refused).toBe(0);
    expect(r.written).toEqual(['intent.submit', 'intent.submit', 'intent.submit']);
  });

  it('allowlist on, edit mode off: the same sends are refused before the socket', async () => {
    await drag(IDS.chorus, [-1, -2]);
    const r = await replay(false);
    expect(r.written).toEqual([]);
    expect(r.refused).toBe(2);
  });
});
