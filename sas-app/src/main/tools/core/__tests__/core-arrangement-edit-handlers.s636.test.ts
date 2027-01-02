/**
 * @jest-environment node
 *
 * S-636 (D-499 headless parity): the arrangement agent tools on a core project, through the registry (the HTTP / MCP /
 * CLI door), against the S7 fake core (fixtures/core-s7-fake-core.ts: the contract's own applyOps over the core's
 * catalog rule, D12 batch ids, the baseSeq CAS):
 *   - the edit tools run their one handler body over the core's arrangement (getDoc, one applyOps per edit pinned to
 *     the head the plan read), with the legacy replies; the music DB, the legacy engine and the legacy arrangement
 *     runtime are never touched;
 *   - an edit that lands between the read and the write is refused (`arrangement_changed`), nothing applied; a lost
 *     reply is re-sent exactly once (applied once); a playing arrangement is re-cued in place after an edit;
 *   - `arrangement_set_scene_gain` is the core's scene strip (`mix.setLevel`); the cloud draft feedback / remix run on
 *     the gateway only; the rest of the row stays refused;
 *   - the shared handlers bind a core project ONLY inside the registry's core route (a direct call is still refused).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../../../services/core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));
const mockGateway: Array<{ call: string; args: unknown[] }> = [];
jest.mock('../../../services/arranger/upload-client', () => {
  class ArrangerAuthError extends Error {}
  return {
    ArrangerAuthError,
    postFeedback: async (...args: unknown[]) => {
      mockGateway.push({ call: 'postFeedback', args });
      return { accepted: 1, dispositions: { blk_01: 'lock' } };
    },
    remixDraft: async (...args: unknown[]) => {
      mockGateway.push({ call: 'remixDraft', args });
      return { draft_id: 'child-1', parent_draft_id: String(args[0]), rerolled_blocks: ['blk_02'], locked_blocks: ['blk_01'], status: 'queued' };
    },
    getDraft: async (id: string) => {
      mockGateway.push({ call: 'getDraft', args: [id] });
      return { status: 'ready', duration_seconds: 12, lufs: -14, audio_url: 'https://example.invalid/a.m4a', peaks_url: 'https://example.invalid/p.json' };
    },
  };
});

import { orderedInstances, type ArrangementDoc } from '@signalsandsorcery/arranger-contract';
import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import type { OperationResult } from '../../../../shared/types/tool-registry.types';
import { ArrangementDocClient, noteArrangementSessionChanged } from '../../../../audio-engine/arrangement-doc-client';
import { BatchIdMinter } from '../../../../audio-engine/arrangement-batch-ids';
import { ARRANGEMENT_ID, FakeCoreS7, labelOp, listingWith } from '../../../services/__tests__/fixtures/core-s7-fake-core';
import { installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS, PROJECT_REF_ID } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests } from '../../../services/core-arrangement-doc';
import { _setCoreEditFollowForTests, followCoreArrangementEdit } from '../../../services/core-arrangement-store';
import { _setCoreTransportEngineForTests, type CoreTransportEngine } from '../../../services/core-arrangement-transport';
import { activeCoreDocument } from '../../../services/core-document-runtime';
import { findCoreScene } from '../../../services/core-document';
import { setCurrentCoreProject } from '../../../services/core-project-state';
import { coreState } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { CORE_ROUTED_DOC_FREE, CORE_ROUTED_READS, CORE_ROUTED_TOOLS, classifyToolForCore } from '../../tool-core-classification';
import { CORE_SHARED_HANDLER_TOOLS } from '../../lib/core-shared-route';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';
import { arrangementEditTools, arrangement_get } from '../../arrangement-edit-tools';
import { arrangementKickTools } from '../../arrangement-kick-tools';
import { arrangerTools } from '../../arranger-tools';

let fake: FakeCoreS7;
let client: ArrangementDocClient;
const follows: string[] = [];
const registry = ToolRegistry.getInstance();
const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const noSleep = async (): Promise<void> => undefined;
const applies = (): Array<Record<string, unknown>> => fake.arrCalls.filter((c) => c.method === 'arrangement.applyOps').map((c) => c.params);
const docNow = (): ArrangementDoc => fake.arrDoc as ArrangementDoc;
const order = (d: ArrangementDoc): string[] => orderedInstances(d).map((i) => String(i.id));

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registry.clear();
  registry.registerAll([...arrangementEditTools, ...arrangementKickTools, ...arrangerTools]);
  fake = installFakeCoreS6(new FakeCoreS7()) as FakeCoreS7;
  client = new ArrangementDocClient(() => fake, { batchIds: new BatchIdMinter('abcdefghijklmnopqrst'), sleep: noSleep, log: () => undefined });
  _setCoreArrangementClientForTests(async () => client);
  _setCoreArrangementListingForTests(() => listingWith([ARRANGEMENT_ID]));
  noteArrangementSessionChanged();
  follows.length = 0;
  _setCoreEditFollowForTests(async (id: string) => {
    follows.push(id);
    return 'not-playing';
  });
  mockGateway.length = 0;
});

afterEach(() => {
  _setCoreEditFollowForTests(null);
  _setCoreTransportEngineForTests(null);
  _setCoreArrangementClientForTests(null);
  _setCoreArrangementListingForTests(null);
  uninstallFakeCoreS6();
  registry.clear();
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('every shared tool is core-routed with a core handler; the rest of the row stays refused', () => {
    for (const n of CORE_SHARED_HANDLER_TOOLS) {
      expect(CORE_ROUTED_TOOLS).toContain(n);
      expect(typeof CORE_TOOL_HANDLERS[n]).toBe('function');
    }
    expect(CORE_TOOL_HANDLERS.arrangement_set_scene_gain).toBeDefined();
    expect(classifyToolForCore('arranger_get_draft')).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
    expect(CORE_ROUTED_READS.has('arrangement_get')).toBe(true);
    expect(CORE_ROUTED_DOC_FREE.has('arranger_feedback')).toBe(true);
    const refused = [
      'arranger_push',
      'arranger_create_draft',
      'arranger_status',
    ];
    for (const n of refused) expect(classifyToolForCore(n)).toEqual({ core: 'unsupported', family: 'arrangement' });
    expect(classifyToolForCore('arranger_export_ableton')).toEqual({ core: 'unsupported', family: 'freeze-render' });
  });
});

describe('reads', () => {
  it('arrangement_get reads the core document: instances, scenes, the core undo top (redo unknown)', async () => {
    const r = await run('arrangement_get');
    expect(r.success).toBe(true);
    const c = r.changes as Record<string, unknown>;
    expect(c.arrangementId).toBe(ARRANGEMENT_ID);
    expect((c.instances as unknown[]).length).toBe(order(docNow()).length);
    expect((c.scenes as Array<{ name: string }>).map((s) => s.name)).toEqual(expect.arrayContaining(['Verse', 'Chorus']));
    expect(c.undo).toEqual({ canUndo: false, canRedo: null, undoLabel: null, redoLabel: null });
    expect(applies()).toHaveLength(0);
  });

  it('no arrangement yet: the legacy refusal (arrangement_start makes one); nothing sent', async () => {
    _setCoreArrangementListingForTests(() => listingWith([]));
    const r = await run('arrangement_insert_instance', { scene: 'Chorus' });
    expect(r.error).toBe('no_arrangement');
    expect(r.remediation?.mcp).toEqual({ tool: 'arrangement_start', args: {} });
    expect(fake.arrCalls).toHaveLength(0);
  });

  it('a read-only project still reads (and copies) but refuses an edit', async () => {
    setCurrentCoreProject(coreState({ readOnly: true, mode: 'readOnly', readOnlyWhy: 'newer' }));
    expect((await run('arrangement_get')).success).toBe(true);
    expect((await run('arrangement_copy', { sections: [0] })).success).toBe(true);
    const w = await run('arrangement_move_instance', { index: 0, toIndex: 1 });
    expect(w.success).toBe(false);
    expect(applies()).toHaveLength(0);
  });
});

describe('edits (one applyOps per edit, the legacy replies)', () => {
  it('insert a scene by name: one batch pinned to the head read, a batch id, the timeline after it, undoable', async () => {
    const before = order(docNow()).length;
    const head = fake.arrHead;
    const r = await run('arrangement_insert_instance', { scene: 'Chorus', index: 0, label: 'Cold open' });
    expect(r.success).toBe(true);
    expect(applies()).toHaveLength(1);
    expect(applies()[0]).toMatchObject({ arrangementId: ARRANGEMENT_ID, baseSeq: head, source: 'edit', firstBaseSeq: head });
    expect(typeof applies()[0].batchId).toBe('string');
    expect(order(docNow())).toHaveLength(before + 1);
    const c = r.changes as Record<string, unknown>;
    expect((c.timeline as string[])[0]).toMatch(/^#0 Cold open/);
    expect(c).toMatchObject({ arrangementId: ARRANGEMENT_ID, canUndo: true, canRedo: null });
    expect(r.events?.map((e) => [e.type, (e.payload as Record<string, unknown>).projectId])).toEqual([['arrangement:edited', PROJECT_REF_ID]]);
    expect(follows).toEqual([ARRANGEMENT_ID]);
    // The same undo stack the core's arrangement_undo steps.
    const u = await run('arrangement_undo');
    expect(u.success).toBe(true);
    expect(order(docNow())).toHaveLength(before);
  });

  it('move, mute a row, set the pickup, delete: each one batch, the doc follows', async () => {
    const first = order(docNow())[0];
    expect((await run('arrangement_move_instance', { index: 0, toIndex: 1 })).success).toBe(true);
    expect(order(docNow())[1]).toBe(first);
    const m = await run('arrangement_set_track_mute', { track: 'Bass', muted: true });
    expect(m.success).toBe(true);
    expect(m.changes).toMatchObject({ trackId: IDS.bass, muted: true });
    expect(docNow().trackStates?.[IDS.bass as never]?.muted).toBe(true);
    const p = await run('arrangement_set_pickup', { bars: 2 });
    expect(p.success).toBe(true);
    expect(docNow().pickupBars).toBe(2);
    const n = order(docNow()).length;
    expect((await run('arrangement_delete_instance', { index: 0 })).success).toBe(true);
    expect(order(docNow())).toHaveLength(n - 1);
    expect(applies()).toHaveLength(4);
  });

  it('copy a section, paste it at the end: the session clipboard, one batch', async () => {
    const n = order(docNow()).length;
    const c = await run('arrangement_copy', { sections: [0] });
    expect(c.success).toBe(true);
    expect(applies()).toHaveLength(0);
    const p = await run('arrangement_paste', {});
    expect(p.success).toBe(true);
    expect(order(docNow())).toHaveLength(n + 1);
  });

  it('every other edit family: one applyOps each, the core head moves, the legacy messages', async () => {
    const steps: Array<[string, Record<string, unknown>, string]> = [
      ['arrangement_duplicate_instance', { index: 0 }, 'Duplicate Verse.'],
      ['arrangement_resize_instance', { index: 0, lengthBars: 8 }, 'Resize Verse (1) to 8 bars.'],
      ['arrangement_set_layer', { index: 0, track: 'Bass', play: 'off' }, 'Edit Bass.'],
      ['arrangement_set_layer', { index: 0, track: 'Bass', play: 'on', fadeInBeats: 4 }, 'Edit Bass.'],
      ['arrangement_fade_section', { index: 0, edge: 'in', bars: 1 }, ''],
      ['arrangement_split', { track: 'Bass', bar: 2 }, 'Split Bass at bar 2.'],
      ['arrangement_join', { track: 'Bass', fromBar: 1, toBar: 4 }, ''],
      ['arrangement_split', { track: 'Bass', bar: 2 }, 'Split Bass at bar 2.'],
      ['arrangement_set_clip', { track: 'Bass', bar: 2, gainDb: -3 }, 'Gain Bass at bar 2.'],
      ['arrangement_trim_clip', { track: 'Bass', bar: 2, edge: 'start', toBar: 3 }, 'Trim Bass to start at bar 3.'],
      ['arrangement_delete_region', { index: 0, track: 'Bass', fromBar: 1, toBar: 1 }, ''],
      ['arrangement_duplicate', { sections: [0] }, 'Duplicate Verse (1).'],
      ['arrangement_set_track_solo', { track: 'Drums', soloed: true }, 'Solo Drums.'],
      ['arrangement_restore_track', { track: 'Bass' }, 'Restore Bass.'],
    ];
    for (const [name, params, message] of steps) {
      const sent = applies().length;
      const head = fake.arrHead;
      const r = await run(name, params);
      expect({ name, success: r.success, error: r.error }).toEqual({ name, success: true, error: undefined });
      if (message) expect(r.message).toBe(message);
      expect(applies()).toHaveLength(sent + 1);
      expect(fake.arrHead).toBe(head + 1);
    }
    // A refusal in the contract's words: no treatment to remove (none can be placed on core yet).
    const t = await run('arrangement_remove_treatment', { index: 0, track: 'Bass', bar: 1 });
    expect(t.error).toBe('invalid');
  });

  it('a selector that does not resolve answers the legacy envelope; nothing sent', async () => {
    const r = await run('arrangement_set_layer', { index: 0, track: 'no such layer', play: 'off' });
    expect(r.success).toBe(false);
    expect(applies()).toHaveLength(0);
  });

  it('an op the contract drops answers no_change with its reason; nothing re-cued', async () => {
    const r = await run('arrangement_resize_instance', { index: 0, lengthBars: 100000 });
    expect(r.success).toBe(false);
    expect(follows).toEqual([]);
  });
});

describe('read-then-write and uncertain outcomes', () => {
  it('an edit that lands between the read and the write: arrangement_changed, the plan is not applied', async () => {
    const first = order(docNow())[0];
    fake.beforeStep = (): boolean => {
      fake.foreignEdit([labelOp(fake, 0, 'Phone')]);
      return false;
    };
    const r = await run('arrangement_move_instance', { index: 0, toIndex: 1 });
    expect(r.success).toBe(false);
    expect(r.error).toBe('arrangement_changed');
    expect(r.remediation?.retryable).toBe(true);
    expect(order(docNow())[0]).toBe(first);
    expect(fake.rows.at(-1)?.label).toBe('Foreign');
    expect(follows).toEqual([]);
  });

  it('another writer on the same client (the pane) moves the head first: the stale plan is refused, not merged', async () => {
    const first = order(docNow())[0];
    const real = client.applyOps.bind(client);
    jest.spyOn(client, 'applyOps').mockImplementationOnce(async (...args: Parameters<ArrangementDocClient['applyOps']>) => {
      await real(ARRANGEMENT_ID, [labelOp(fake, 0, 'Pane')], { source: 'edit', label: 'Label' });
      return real(...args);
    });
    const r = await run('arrangement_move_instance', { index: 0, toIndex: 1 });
    expect(r.error).toBe('arrangement_changed');
    expect(order(docNow())[0]).toBe(first);
  });

  it('the core drops every op (its catalog disagrees): no_change with the reason; nothing re-cued', async () => {
    jest.spyOn(client, 'applyOps').mockImplementationOnce(async (_id: string, ops: readonly unknown[]) => ({
      ok: true,
      data: { seq: null, headSeq: fake.arrHead, applied: [], dropped: [{ index: 0, op: ops[0] as never, reason: 'unknown_track' as never }] },
    }));
    const r = await run('arrangement_move_instance', { index: 0, toIndex: 1 });
    expect(r.error).toBe('no_change');
    expect(r.message).toContain('unknown_track');
    expect(follows).toEqual([]);
  });

  it('mgmt B1: a reply lost WITHOUT a commit while a pane edit lands: the re-send is not re-based; arrangement_changed', async () => {
    const first = order(docNow())[0];
    const rowsBefore = fake.rows.length;
    let calls = 0;
    fake.beforeStep = (): boolean => {
      calls += 1;
      if (calls === 1) fake.foreignEdit([labelOp(fake, 0, 'Pane')]);
      return calls < 2;
    };
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'RPC_TIMEOUT', error: 'timed out' };
    const r = await run('arrangement_move_instance', { index: 0, toIndex: 1 });
    expect(r.error).toBe('arrangement_changed');
    expect(r.remediation?.retryable).toBe(true);
    // Exactly one commit since the call began: the pane's. The stale plan never landed on the new head.
    expect(fake.rows.slice(rowsBefore).map((x) => x.label)).toEqual(['Foreign']);
    expect(order(docNow())[0]).toBe(first);
    const sent = applies();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ batchId: sent[0].batchId, baseSeq: sent[0].baseSeq });
    expect(follows).toEqual([]);
  });

  it('a lost reply is re-sent exactly once: applied once, answered as applied', async () => {
    const n = order(docNow()).length;
    fake.arrCommitThenTimeout = true;
    const r = await run('arrangement_insert_instance', { scene: 'Verse' });
    expect(r.success).toBe(true);
    expect(order(docNow())).toHaveLength(n + 1);
    const ids = applies().map((p) => p.batchId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it('the project changes while the edit is in flight: it says the edit applied to the previous project (mgmt NIT)', async () => {
    fake.beforeStep = (): boolean => {
      setCurrentCoreProject(coreState({ id: 'core:/elsewhere/Other.sasproject' }));
      return false;
    };
    const r = await run('arrangement_move_instance', { index: 0, toIndex: 1 });
    expect(r.success).toBe(false);
    expect(r.error).toBe('PROJECT_CHANGED_WHILE_WAITING');
    expect(r.changes).toMatchObject({ appliedToPreviousProject: true });
    expect(r.message).toMatch(/was applied to the project that was open when it was sent/);
    expect(follows).toEqual([]);
  });

  it('the project changes while an uncertain edit is in flight: write_fate_unknown, never re-sent there', async () => {
    fake.beforeStep = (): boolean => {
      setCurrentCoreProject(coreState({ id: 'core:/elsewhere/Other.sasproject' }));
      return false;
    };
    fake.arrCommitThenTimeout = true;
    const r = await run('arrangement_move_instance', { index: 0, toIndex: 1 });
    expect(r.error).toBe('write_fate_unknown');
    expect(applies()).toHaveLength(1);
  });

  it('a core refusal is said with its code; nothing applied', async () => {
    fake.arrFailNext = { method: 'arrangement.applyOps', errorCode: 'UPDATE_REQUIRED', error: 'update required' };
    const r = await run('arrangement_move_instance', { index: 0, toIndex: 1 });
    expect(r.success).toBe(false);
    expect(r.error).toBe('engine_error');
    expect(r.changes).toMatchObject({ coreErrorCode: 'UPDATE_REQUIRED' });
  });
});

describe('playback follows an edit', () => {
  function transport(state: Record<string, unknown>, calls: string[]): CoreTransportEngine {
    const ok = async (v: unknown = {}): Promise<{ ok: true; data: unknown }> => ({ ok: true, data: v });
    return {
      arrangementGetState: async () => {
        calls.push('getState');
        return ok(state);
      },
      arrangementSetLoopRange: async (range: unknown, id?: string) => {
        calls.push(`setLoopRange:${id ?? ''}:${JSON.stringify(range)}`);
        return ok({ looping: false, startFrame: 0, endFrame: 0 });
      },
    } as unknown as CoreTransportEngine;
  }

  it('the playing arrangement is re-cued in place (its loop kept); a stopped one is left for its next play', async () => {
    _setCoreEditFollowForTests(null);
    const calls: string[] = [];
    _setCoreTransportEngineForTests(transport({ built: true, playing: true, arrangementId: ARRANGEMENT_ID, loopRange: { startFrame: 0, endFrame: 96000 } }, calls));
    await expect(followCoreArrangementEdit(ARRANGEMENT_ID)).resolves.toBe('recued');
    expect(calls.filter((c) => c.startsWith('setLoopRange'))).toEqual([`setLoopRange:${ARRANGEMENT_ID}:{"startFrame":0,"endFrame":96000}`]);
    const stopped: string[] = [];
    _setCoreTransportEngineForTests(transport({ built: true, playing: false, arrangementId: ARRANGEMENT_ID }, stopped));
    await expect(followCoreArrangementEdit(ARRANGEMENT_ID)).resolves.toBe('not-playing');
    expect(stopped).toEqual(['getState']);
  });
});

describe('the scene level and the cloud drafts', () => {
  it('arrangement_set_scene_gain writes the scene strip (mix.setLevel), the legacy reply; null resets to 0 dB', async () => {
    const r = await run('arrangement_set_scene_gain', { scene: 'Chorus', gainDb: -2.5 });
    expect(r.success).toBe(true);
    expect(r.changes).toEqual({ scene: 'Chorus', scene_id: IDS.chorus, gain_db: -2.5 });
    expect(r.message).toBe('"Chorus" set to -2.5 dB');
    expect(findCoreScene(activeCoreDocument()!.doc.project, IDS.chorus)?.scene.levelDb).toBe(-2.5);
    expect(r.events?.map((e) => e.type)).toEqual(['scene:level-changed']);
    expect(follows).toEqual([ARRANGEMENT_ID]);
    const z = await run('arrangement_set_scene_gain', { scene: 'Chorus', gainDb: null });
    expect(z.changes).toMatchObject({ gain_db: null });
    expect(findCoreScene(activeCoreDocument()!.doc.project, IDS.chorus)?.scene.levelDb).toBe(0);
    const bad = await run('arrangement_set_scene_gain', { scene: 'Chorus', gainDb: 40 });
    expect(bad.error).toBe('validation_failed');
  });

  it('arranger_feedback / arranger_remix / arranger_get_draft reach the gateway only', async () => {
    const f = await run('arranger_feedback', { draftId: 'd-1', blockId: 'blk_01', verdict: 'lock' });
    expect(f.success).toBe(true);
    const m = await run('arranger_remix', { draftId: 'd-1' });
    expect(m.changes).toMatchObject({ draftId: 'child-1', parentDraftId: 'd-1' });
    const g = await run('arranger_get_draft', { draftId: 'd-1' });
    expect(g.changes).toMatchObject({ status: 'ready' });
    expect(mockGateway.map((x) => x.call)).toEqual(['postFeedback', 'remixDraft', 'getDraft']);
    expect(fake.arrCalls).toHaveLength(0);
  });

  describe('placing a treatment asks the engine what it plays', () => {
    const engine = (capabilities: Record<string, unknown> | null): void =>
      _setCoreTransportEngineForTests({
        arrangementGetState: async () => (capabilities ? { ok: true, data: { capabilities } } : { ok: false, error: 'busy' }),
      } as unknown as CoreTransportEngine);
    const place = async (type: string): Promise<OperationResult> => {
      const trackId = String(Object.keys(Object.values(docNow().variants)[0].layers)[0] ?? IDS.bass);
      return run('arrangement_place_treatment', { index: 0, trackId, type, bar: 1 });
    };

    it('the description names the types no engine plays, and only those', () => {
      const tool = arrangementEditTools.find((t) => t.name === 'arrangement_place_treatment')!;
      const refused = tool.description.split('\n').filter((line) => line.includes('NOT AVAILABLE YET')).map((line) => line.trim().split(' ')[1]);
      expect(refused).toEqual(['crash_wash', 'impact_hit']);
    });

    it('one it plays goes to the core as one edit', async () => {
      engine({ seekRollIn: true, treatments: ['reverse_bar'] });
      const r = await place('reverse_bar');
      expect(r.success).toBe(true);
      expect(applies()).toHaveLength(1);
      expect(applies()[0].ops).toEqual([expect.objectContaining({ op: 'set_treatment', treatment: expect.objectContaining({ type: 'reverse_bar', bar: 1 }) })]);
    });

    it('one it does not play, an engine without the list, and an engine that does not answer: refused in words, nothing sent', async () => {
      engine({ seekRollIn: true, treatments: ['reverse_bar'] });
      expect(await place('crash_wash')).toMatchObject({ success: false, error: 'treatment_not_played', message: 'Crash wash is not available yet: this engine does not play it.' });
      engine({ seekRollIn: true });
      expect(await place('reverse_bar')).toMatchObject({ success: false, error: 'treatment_not_played' });
      engine(null);
      expect(await place('reverse_bar')).toMatchObject({ success: false, error: 'engine_error' });
      expect(applies()).toHaveLength(0);
    });
  });

  it('the rest of the row is refused before any handler runs', async () => {
    for (const n of ['arranger_push', 'arranger_status']) {
      const r = await run(n, {});
      expect(r.error).toBe('unsupported_in_core_project');
    }
    expect(fake.arrCalls).toHaveLength(0);
  });
});

describe('the shared handlers bind a core project only inside the core route', () => {
  it('a direct call of the handler (an IPC or panel door) is refused; nothing read', async () => {
    const r = await arrangement_get.handler({});
    expect(r.success).toBe(false);
    expect(r.error).toBe('unsupported_in_core_project');
    expect(fake.arrCalls).toHaveLength(0);
  });
});
