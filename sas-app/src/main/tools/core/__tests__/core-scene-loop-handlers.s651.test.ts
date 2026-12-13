/**
 * @jest-environment node
 *
 * S-651 (sas-engine-core ADR 0006 amendment S-651, mgmt's ruling on #47) on a core project, headless:
 *   - scene_get_loop_range / scene_set_loop_range run their CORE handlers (the legacy ones never run): the scene is
 *     resolved in the core document, the range is the core's `scene.getLoopRanges` / `scene.setLoopRange`, the replies
 *     keep the legacy shapes, and no transport.setLoopRange, music-DB read or SceneLoopRangeService write happens;
 *   - the renderer's scene:setLoopRange / scene:getLoopRanges paths (setCoreSceneLoopRange / getCoreSceneLoopRanges);
 *   - the set's reply carries scene:loop-range-changed (as v1's) and the core's event.sceneLoopRangeChanged becomes
 *     scene:loop-range-changed (relayCoreSceneLoopEvent) for every other change, the set's own echo skipped;
 *   - clip_launcher_set_enabled / set_quantisation run as-is with the ledger reason 'engine-session' and bind the
 *     project from the core document (they were refused before).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

const legacyEngine = {
  clipLauncherSetEnabled: jest.fn(async (enabled: boolean) => ({ ok: true, data: { success: true, enabled } })),
  clipLauncherSetQuantisation: jest.fn(async (type: string) => ({ ok: true, data: { success: true, quantisation: type } })),
  transportSetLoopRange: jest.fn(async () => {
    throw new Error('transport.setLoopRange was sent on a core project');
  }),
};

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(async () => legacyEngine),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { DomainEventBus } from '../../../services/domain-event-bus';
import { getSceneLoopRangeService } from '../../../services/scene-loop-range-service';
import { CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import {
  _setCoreSceneLoopEngineForTests,
  getCoreSceneLoopRanges,
  relayCoreSceneLoopEvent,
  _resetCoreSceneLoopEchoesForTests,
  expectCoreSceneLoopEcho,
  setCoreSceneLoopRange,
  type CoreSceneLoopEngine,
} from '../../../services/core-scene-loops';
import { clip_launcher_set_enabled, clip_launcher_set_quantisation } from '../../clip-launcher-tools';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import type { BridgeResult } from '../../../../audio-engine/bridge-interface';
import type { CoreSceneLoopReply } from '../../../../audio-engine/engine-mixins/scene-project-midi';
import type { SceneLoopRange } from '../../../../shared/utils/scene-loop-range';
import { installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';

/** The core's two loop-range methods as sas-engine-core `crates/core/src/scene_loops.rs` answers them (Verse: 4 bars). */
class FakeLoopCore implements CoreSceneLoopEngine {
  readonly ranges = new Map<string, SceneLoopRange>();
  readonly calls: Array<{ sceneId: string; range: SceneLoopRange | null }> = [];
  private bars: Record<string, number> = { [IDS.verse]: 4, [IDS.chorus]: 8 };

  async sceneSetLoopRange(sceneId: string, range: SceneLoopRange | null): Promise<BridgeResult<CoreSceneLoopReply>> {
    this.calls.push({ sceneId, range });
    const bars = this.bars[sceneId];
    if (bars === undefined) return { ok: false, errorCode: 'SCENE_NOT_FOUND', error: `No scene '${sceneId}'` };
    if (range && (range.startBar < 0 || range.endBar > bars)) {
      return { ok: false, errorCode: 'INVALID_LOOP_RANGE', error: `loop range [${range.startBar}, ${range.endBar}) is outside the scene's 0..${bars} bars` };
    }
    const full = range !== null && range.startBar === 0 && range.endBar === bars;
    if (range === null || full) this.ranges.delete(sceneId);
    else this.ranges.set(sceneId, range);
    const r = range === null || full ? null : range;
    return { ok: true, data: { success: true, sceneId, startBar: r?.startBar ?? null, endBar: r?.endBar ?? null, sceneBars: bars } };
  }

  async sceneGetLoopRanges(): Promise<BridgeResult<{ ranges: Record<string, SceneLoopRange> }>> {
    return { ok: true, data: { ranges: Object.fromEntries(this.ranges) } };
  }
}

let fake: FakeLoopCore;
const registry = ToolRegistry.getInstance();

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
  registry.register(clip_launcher_set_enabled);
  registry.register(clip_launcher_set_quantisation);
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  getSceneLoopRangeService().clearAll();
  registerTools();
  installFakeCore();
  fake = new FakeLoopCore();
  _setCoreSceneLoopEngineForTests(async () => fake);
  _resetCoreSceneLoopEchoesForTests();
  legacyEngine.clipLauncherSetEnabled.mockClear();
  legacyEngine.clipLauncherSetQuantisation.mockClear();
});

afterEach(() => {
  _setCoreSceneLoopEngineForTests(null);
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('the ledgers', () => {
  it('routes the scene loop tools to core handlers and runs the clip launcher tools as engine-session', () => {
    for (const t of ['scene_get_loop_range', 'scene_set_loop_range']) {
      expect(classifyToolForCore(t)).toEqual({ core: 'native', route: 'core' });
      expect(typeof CORE_TOOL_HANDLERS[t]).toBe('function');
    }
    for (const t of ['clip_launcher_set_enabled', 'clip_launcher_set_quantisation']) {
      expect(classifyToolForCore(t)).toEqual({ core: 'native', route: 'as-is', why: 'engine-session' });
    }
  });
});

describe('scene_set_loop_range / scene_get_loop_range on a core project', () => {
  it('sets, reads and clears through the core, in the legacy shapes, with no app-side copy', async () => {
    const r = await run('scene_set_loop_range', { sceneId: 'Verse', startBar: 1, endBar: 2 });
    expect(r.success).toBe(true);
    expect(r.changes).toEqual({ sceneId: IDS.verse, sceneName: 'Verse', startBar: 1, endBar: 2, sceneBars: 4 });
    expect(r.message).toBe("'Verse' now loops bars 1-2 (of 4)");
    expect(fake.calls).toEqual([{ sceneId: IDS.verse, range: { startBar: 1, endBar: 2 } }]);
    expect(getSceneLoopRangeService().get(IDS.verse)).toBeNull();

    const g = await run('scene_get_loop_range', { sceneId: 'Verse' });
    expect(g.success).toBe(true);
    expect(g.changes).toEqual({ sceneId: IDS.verse, sceneName: 'Verse', startBar: 1, endBar: 2, sceneBars: 4 });

    const c = await run('scene_set_loop_range', { sceneId: 'Verse', clear: true });
    expect(c.success).toBe(true);
    expect(c.changes).toMatchObject({ startBar: null, endBar: null, sceneBars: 4 });
    expect(fake.calls[1]).toEqual({ sceneId: IDS.verse, range: null });
    const g2 = await run('scene_get_loop_range', { sceneId: 'Verse' });
    expect(g2.message).toBe("Scene 'Verse' has no loop markers (loops all 4 bars)");
    expect(legacyEngine.transportSetLoopRange).not.toHaveBeenCalled();
  });

  it("refuses what the core refuses, with the legacy suggestion, and checks integers before sending", async () => {
    const r = await run('scene_set_loop_range', { sceneId: 'Verse', startBar: 2, endBar: 9 });
    expect(r.success).toBe(false);
    expect(r.error).toContain('outside the scene');
    expect(r.suggestion).toContain('scene_get_bars');
    const f = await run('scene_set_loop_range', { sceneId: 'Verse', startBar: 1.5, endBar: 3 });
    expect(f.success).toBe(false);
    expect(fake.calls).toHaveLength(1);
  });

  it("returns scene:loop-range-changed in the set's reply and the relay skips that set's echo only (mgmt's fold)", async () => {
    const seen: unknown[] = [];
    const off = DomainEventBus.getInstance().subscribe('scene:loop-range-changed', (e) => seen.push(e.payload));
    const r = await run('scene_set_loop_range', { sceneId: 'Verse', startBar: 1, endBar: 3 });
    expect((r.events ?? []).map((e) => [e.type, e.payload])).toEqual([['scene:loop-range-changed', { sceneId: IDS.verse, startBar: 1, endBar: 3 }]]);
    const once = { sceneId: IDS.verse, startBar: 1, endBar: 3 };
    expect(seen).toEqual([once]);
    // The core's echo of that set: skipped. Another scene's change, a malformed event: told / ignored as before.
    await relayCoreSceneLoopEvent({ sceneId: IDS.verse, startBar: 1, endBar: 3 });
    await relayCoreSceneLoopEvent({ sceneId: IDS.chorus, startBar: null, endBar: null });
    await relayCoreSceneLoopEvent({ startBar: 1 });
    expect(seen).toEqual([once, { sceneId: IDS.chorus, startBar: null, endBar: null }]);
    // The echo is skipped once: the same values again (a refit, another client) are told.
    await relayCoreSceneLoopEvent({ sceneId: IDS.verse, startBar: 1, endBar: 3 });
    expect(seen).toHaveLength(3);
    // A whole-scene range is a clear: its echo (nulls) is the one skipped.
    seen.length = 0;
    await run('scene_set_loop_range', { sceneId: 'Verse', startBar: 0, endBar: 4 });
    await relayCoreSceneLoopEvent({ sceneId: IDS.verse, startBar: null, endBar: null });
    expect(seen).toEqual([{ sceneId: IDS.verse, startBar: null, endBar: null }]);
    // Only the announced range is the echo: another change of the same scene meanwhile (a refit) is told.
    seen.length = 0;
    const pending = expectCoreSceneLoopEcho(IDS.verse, { startBar: 1, endBar: 2 });
    await relayCoreSceneLoopEvent({ sceneId: IDS.verse, startBar: 2, endBar: 3 });
    await relayCoreSceneLoopEvent({ sceneId: IDS.verse, startBar: 1, endBar: 2 });
    pending.cancel();
    expect(seen).toEqual([{ sceneId: IDS.verse, startBar: 2, endBar: 3 }]);
    // A refused set announces nothing: a later event with its range is told.
    seen.length = 0;
    const bad = await run('scene_set_loop_range', { sceneId: 'Verse', startBar: 2, endBar: 9 });
    expect(bad.success).toBe(false);
    await relayCoreSceneLoopEvent({ sceneId: IDS.verse, startBar: 2, endBar: 9 });
    expect(seen).toEqual([{ sceneId: IDS.verse, startBar: 2, endBar: 9 }]);
    off();
  });
});

describe("the renderer's loop marker paths on a core project", () => {
  it('scene:setLoopRange answers in setSceneLoopRangeAndSync shape and scene:getLoopRanges in getMany shape', async () => {
    expect(await setCoreSceneLoopRange(IDS.chorus, { startBar: 2, endBar: 6 })).toEqual({ success: true, range: { startBar: 2, endBar: 6 }, sceneBars: 8 });
    expect(await setCoreSceneLoopRange('nope', { startBar: 0, endBar: 1 })).toMatchObject({ success: false, reason: 'not_found' });
    expect(await setCoreSceneLoopRange(IDS.chorus, { startBar: 4, endBar: 12 })).toMatchObject({ success: false, reason: 'invalid_range' });
    expect(await getCoreSceneLoopRanges([IDS.verse, IDS.chorus])).toEqual({ [IDS.verse]: null, [IDS.chorus]: { startBar: 2, endBar: 6 } });
  });
});

describe('clip_launcher_* on a core project', () => {
  it('runs the legacy handler (it sends only the flags the core serves) instead of refusing', async () => {
    const e = await run('clip_launcher_set_enabled', { enabled: true });
    expect(e.success).toBe(true);
    expect(legacyEngine.clipLauncherSetEnabled).toHaveBeenCalledWith(true);
    const q = await run('clip_launcher_set_quantisation', { type: 'fourBar' });
    expect(q.success).toBe(true);
    expect(q.changes).toEqual({ quantisation: 'fourBar' });
    expect(legacyEngine.clipLauncherSetQuantisation).toHaveBeenCalledWith('fourBar');
  });
});
