/**
 * @jest-environment node
 *
 * P4a of the Rust-only cutover (S-871). Steve, verbatim: D-679 "Undo only for now (Recommended)", D-682 "Refuse,
 * point elsewhere (Recommended)".
 *   - sas_history_list / sas_inspect_history on a core project read the core's ONE undo history (`intent.history`):
 *     the undo steps newest first (history[0] is what user_undo pops), then the redo steps. Headless: run through the
 *     real registry gate with the fake core; the legacy handler, the legacy engine and the music DB throw if reached.
 *   - the checkpoint / undo / prune / delete history tools, sas_reconcile_* and db_query / db_describe_schema are
 *     refused before any handler runs, with words that name the alternative.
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

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { classifyToolForCore, coreClassReason, CORE_ROUTED_READS, CORE_ROUTED_TOOLS } from '../../tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { FakeCore, installFakeCore, uninstallFakeCore } from '../../../services/__tests__/fixtures/core-s4-fake-core';
import { makeCoreIntentClient, parseHistoryReply } from '../../../services/core-intents';
import { CORE_HISTORY_NOTE } from '../core-tool-handlers';

let fake: FakeCore;
const registry = ToolRegistry.getInstance();

const REFUSED: Record<string, RegExp> = {
  sas_history_checkpoint: /user_undo \/ user_redo/,
  sas_history_undo: /user_undo \/ user_redo/,
  sas_history_prune: /user_undo \/ user_redo/,
  sas_history_delete: /user_undo \/ user_redo/,
  sas_reconcile_scan: /cannot happen on projects made with the new engine.*project_document_read/,
  sas_reconcile_surface: /cannot happen on projects made with the new engine.*project_document_read/,
  db_query: /project_document_read.*project_intent_log/,
  db_describe_schema: /project_document_read.*project_intent_log/,
};

/** Every core-routed tool and the refused ones, each with a legacy handler that must never run. */
function registerTools(): void {
  registry.clear();
  for (const name of [...CORE_ROUTED_TOOLS, ...Object.keys(REFUSED)]) {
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
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const changes = (r: OperationResult): Record<string, unknown> => (r.changes ?? {}) as Record<string, unknown>;

beforeEach(() => {
  jest.spyOn(Math, 'random').mockReturnValue(0.99);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  fake = installFakeCore();
});

afterEach(() => {
  uninstallFakeCore();
  registry.clear();
  jest.restoreAllMocks();
});

describe('P4a: sas_history_list / sas_inspect_history on intent.history (D-679)', () => {
  it('are routed core reads (they run on a read-only document too)', () => {
    for (const n of ['sas_history_list', 'sas_inspect_history']) {
      expect(classifyToolForCore(n)).toEqual({ core: 'native', route: 'core' });
      expect(CORE_ROUTED_READS.has(n)).toBe(true);
    }
  });

  it('an empty history: zero steps, the note, one intent.history read and no write', async () => {
    const r = await run('sas_history_list');
    expect(r.success).toBe(true);
    expect(changes(r)).toMatchObject({ source: 'intent.history', history: [], redo: [], undoDepth: 0, redoDepth: 0, note: CORE_HISTORY_NOTE });
    expect(fake.calls.map((c) => c.method)).toEqual(['intent.history']);
    expect(fake.calls[0]?.params).toEqual({ limit: 10 });
  });

  it('lists the undo steps newest first; history[0] is the step user_undo pops, and it moves to the redo side', async () => {
    expect((await run('dsl_track_mute', { trackId: 'Drums', mute: true })).success).toBe(true);
    fake.now += 10_000; // a new gesture
    expect((await run('dsl_track_rename', { trackId: 'Bass', name: 'Low end' })).success).toBe(true);

    const before = await run('sas_history_list');
    expect(before.success).toBe(true);
    const h = changes(before).history as Array<Record<string, unknown>>;
    expect(h).toHaveLength(2);
    expect(h.map((s) => s.position)).toEqual([0, 1]);
    expect(h[0]).toMatchObject({ kind: 'undo', size: 1, created_by: expect.any(String) });
    expect(String(h[0]?.created_at)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // newest first: the rename is on top
    expect((h[0]?.commands as string[])[0]).toBe('track.rename');
    expect((h[1]?.commands as string[])[0]).toBe('mix.setMute');
    expect(changes(before)).toMatchObject({ undoDepth: 2, redoDepth: 0 });

    expect((await run('user_undo')).success).toBe(true);
    const after = await run('sas_inspect_history');
    expect(after.success).toBe(true);
    const ha = changes(after).history as Array<Record<string, unknown>>;
    expect(ha).toHaveLength(1);
    expect((ha[0]?.commands as string[])[0]).toBe('mix.setMute');
    expect(changes(after)).toMatchObject({ undoDepth: 1, redoDepth: 1 });
    expect((changes(after).redo as Array<Record<string, unknown>>)[0]).toMatchObject({ kind: 'redo', position: 0 });
  });

  it('a limit past the core bound is clamped to 16 (and said); a bad limit is refused before any read', async () => {
    const r = await run('sas_history_list', { limit: 500 });
    expect(r.success).toBe(true);
    expect(changes(r).limitClamped).toBe(16);
    expect(fake.calls.at(-1)?.params).toEqual({ limit: 16 });
    const n = fake.calls.length;
    const bad = await run('sas_inspect_history', { limit: 0 });
    expect(bad.success).toBe(false);
    expect(fake.calls.length).toBe(n);
  });

  it('runs on a read-only document (a read)', async () => {
    uninstallFakeCore();
    fake = installFakeCore(new FakeCore(), { readOnly: true, readOnlyWhy: 'recovery', mode: 'recovery' as never });
    const r = await run('sas_history_list');
    expect(r.success).toBe(true);
  });

  it('a core refusal comes back named', async () => {
    jest.spyOn(fake, 'coreIntentHistory').mockResolvedValueOnce({ ok: false, errorCode: 'NO_PROJECT', error: 'no project is open' });
    const r = await run('sas_history_list');
    expect(r.success).toBe(false);
    expect(r.message).toMatch(/no project is open|NO_PROJECT/);
  });
});

describe('P4a: the client and the reply parser', () => {
  it('an engine without intent.history refuses (never throws); a limit outside 1..16 never reaches the wire', async () => {
    const calls: string[] = [];
    const client = makeCoreIntentClient(async () => ({
      coreIntentSubmit: async () => ({ ok: true, data: {} }),
      coreIntentStep: async () => ({ ok: true, data: {} }),
      coreIntentLog: async () => {
        calls.push('log');
        return { ok: true, data: {} };
      },
      coreEntityPutData: async () => ({ ok: true, data: {} }),
    }));
    const r = await client.history(5);
    expect(r.ok).toBe(false);
    expect((await client.history(17)).ok).toBe(false);
    expect((await client.history(0)).ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it('parses the core shape (history_view.rs) and refuses a wrong one', () => {
    const good = parseHistoryReply({
      ok: true,
      data: {
        seq: 9,
        undoDepth: 1,
        redoDepth: 0,
        undo: [{ id: 7, size: 2, undoCommand: 'intent.undoStep', seqs: [9, 8], folds: 1, entries: [{ seq: 9, actor: 'agent:x', at: 1_700_000_000_000, command: 'intent.batch', members: 3, memberCommands: ['mix.setLevel'], folds: 0 }], entriesComplete: false, membersComplete: true }],
        undoMore: false,
        redo: [],
        redoMore: false,
        readOnly: false,
      },
    });
    expect(good.ok).toBe(true);
    if (good.ok) expect(good.data.undo[0]).toMatchObject({ id: 7, size: 2, seqs: [9, 8], entriesComplete: false, entries: [{ memberCommands: ['mix.setLevel'], members: 3 }] });
    expect(parseHistoryReply({ ok: true, data: { seq: 1, undoDepth: 0, redoDepth: 0, undo: [{ id: 'x' }], redo: [] } }).ok).toBe(false);
    expect(parseHistoryReply({ ok: true, data: { undo: [], redo: [] } }).ok).toBe(false);
  });
});

describe('P4a: named refusals that point to the alternative (D-679, D-682)', () => {
  it.each(Object.entries(REFUSED))('%s is refused before its handler, naming what to use instead', async (name, words) => {
    const cls = classifyToolForCore(name);
    expect(cls.core).toBe('unsupported');
    if (cls.core === 'unsupported') expect(coreClassReason(cls)).toMatch(words);
    const r = await run(name, { name: 'pre-mix', sql: 'SELECT 1', engineId: 'x' });
    expect(r.success).toBe(false);
    expect(r.error).toBe('unsupported_in_core_project');
    expect(r.message).toMatch(words);
    expect(fake.calls).toEqual([]);
  });

  it('project_export runs the core\'s project.export (#233 item 10 follow-up); P4b classifies project_verify_backup and project_dependencies', () => {
    expect(classifyToolForCore('project_export')).toEqual({ core: 'native', route: 'core' });
  });
});
