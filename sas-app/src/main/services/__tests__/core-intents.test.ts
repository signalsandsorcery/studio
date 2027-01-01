/**
 * @jest-environment node
 *
 * S-487 (L5 S4, doc 12 §2.4, §8, §8.1): the core write client over a fake core that answers in the core's wire
 * shapes (fixtures/core-s4-fake-core.ts). Never a real engine, never :9998, never user data.
 */
import { describe, it, expect, afterEach, jest } from '@jest/globals';
import {
  CORE_ACTOR_MAX,
  coreActorString,
  coreGroupToken,
  makeCoreIntentClient,
  parseStepReply,
  parseSubmitReply,
  planGroupFor,
} from '../core-intents';
import { coreWriteContextFor, runInCoreWrite, submitCoreIntents, stepCore, awaitCoreSeq } from '../core-write-context';
import { peekCoreDocumentStore } from '../core-document-runtime';
import { getCurrentCoreProject, setCoreProjectClosing, setCurrentCoreProject, type CoreProjectState } from '../core-project-state';

function coreStateOf(): CoreProjectState {
  const c = getCurrentCoreProject();
  if (!c) throw new Error('no core project');
  return c;
}
import { LOCAL_OWNER_ACTOR, SYSTEM_ACTOR, type Actor } from '../../../shared/types/actor';
import { coreFailureResult } from '../../tools/lib/core-tool-result';
import { RunRecorder } from '../run-recorder';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS } from './fixtures/core-s3-transcripts';

/** The core's C-9 grammar (crates/core/src/actor.rs `why_not`), restated: what the app sends must pass it. */
function coreAccepts(a: string): boolean {
  if (a.length > CORE_ACTOR_MAX) return false;
  if (['app', 'user', 'cli', 'mcp'].includes(a)) return true;
  for (const p of ['agent:', 'plugin:']) if (a.startsWith(p)) return /^[A-Za-z0-9._:@/+-]+$/.test(a.slice(p.length));
  return false;
}

/** D26's group grammar (crates/model/src/log.rs `check_group`). */
function groupOk(g: string): boolean {
  return g.length >= 1 && g.length <= 64 && /^[A-Za-z0-9._:-]+$/.test(g);
}

afterEach(() => uninstallFakeCore());

describe('actor and group normalisation (C-9, D26)', () => {
  const agent = (runId?: string, participantId = 'anonymous:http'): Actor => ({ participantId, kind: 'agent', surface: 'http', verified: false, ...(runId ? { runId } : {}) });

  it('maps every surface to an actor the core accepts', () => {
    expect(coreActorString(LOCAL_OWNER_ACTOR)).toBe('app');
    expect(coreActorString(SYSTEM_ACTOR)).toBe('app');
    expect(coreActorString({ participantId: 'anonymous:cli', kind: 'agent', surface: 'cli', verified: false })).toBe('cli');
    expect(coreActorString({ participantId: 'mcp', kind: 'agent', surface: 'mcp', verified: false })).toBe('mcp');
    expect(coreActorString({ participantId: 'plugin:sas-drum', kind: 'agent', surface: 'plugin', verified: true })).toBe('plugin:sas-drum');
    expect(coreActorString(agent('run 42 "x"'))).toBe('agent:run-42--x');
    expect(coreActorString(agent(undefined, 'door:tok_1'))).toBe('agent:door:tok_1');
    for (const a of [agent('é'.repeat(300)), agent(''), agent(undefined, '   ')]) expect(coreAccepts(coreActorString(a))).toBe(true);
  });

  it('builds plan and gesture tokens inside the group grammar', () => {
    expect(planGroupFor('run-1')).toBe('plan:run-1');
    expect(groupOk(planGroupFor('a b/c@d'.repeat(20)) ?? '')).toBe(true);
    expect(planGroupFor('   ')).toBeNull();
    expect(coreGroupToken('fader drag #3')).toBe('fader-drag--3');
    const ctx = coreWriteContextFor(LOCAL_OWNER_ACTOR, 'int_8f14e45f-ceea-467f-a0e6-1c3b5c2f9d1a');
    expect(ctx.group).toBe('plan:call-int_8f14e45f-ceea-467f-a0e6-1c3b5c2f9d1a');
    expect(groupOk(ctx.group ?? '')).toBe(true);
    // NS3: a run id that is not an OPEN run never groups as a plan (or refuses an undo).
    expect(coreWriteContextFor(agent('run-7'), 'int_x').group).toBe('plan:call-int_x');
    const open = jest.spyOn(RunRecorder.getInstance(), 'isOpen').mockImplementation((id: string) => id === 'run-7');
    expect(coreWriteContextFor(agent('run-7'), 'int_x').group).toBe('plan:run-7');
    expect(coreWriteContextFor({ ...LOCAL_OWNER_ACTOR, runId: 'run-7' }, 'int_x').group).toBe('plan:call-int_x'); // a human
    open.mockRestore();
    expect(coreWriteContextFor(agent('run-7'), 'int_x', 'drag-1').group).toBe('drag-1');
  });
});

describe('reply shapes (H1)', () => {
  it('reads a submit, an unchanged answer and a step', () => {
    expect(parseSubmitReply('intent.submit', { ok: true, data: { seq: 9, scope: ['scene:x'], result: { sceneId: 's' } } })).toEqual({
      ok: true,
      data: { seq: 9, changed: true, scope: ['scene:x'], result: { sceneId: 's' } },
    });
    expect(parseSubmitReply('intent.submit', { ok: true, data: { changed: false, headSeq: 4 } })).toEqual({
      ok: true,
      data: { seq: 4, changed: false, scope: [], result: {} },
    });
    expect(parseStepReply(true, { ok: true, data: { seq: 12, scope: [], undoes: 11, steps: [9, 10, 11] } })).toEqual({
      ok: true,
      data: { seq: 12, scope: [], target: 11, steps: [9, 10, 11] },
    });
  });

  it('refuses a reply it cannot read as REPLY_SHAPE, never an unchecked cast', () => {
    for (const data of [null, [], { seq: -1, scope: [] }, { seq: 1, scope: [3] }, { seq: 1, scope: [], result: { trackId: 7 } }]) {
      const r = parseSubmitReply('intent.submit', { ok: true, data });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errorCode).toBe('REPLY_SHAPE');
    }
    expect(parseStepReply(false, { ok: true, data: { seq: 2, scope: [] } }).ok).toBe(false);
  });

  it('passes the typed code and details through, and marks the busy codes retryable', () => {
    const r = parseSubmitReply('intent.submit', { ok: false, errorCode: 'SEQ_CONFLICT', error: 'baseSeq 3 is not 5', details: { seq: 5 } });
    expect(r).toEqual({ ok: false, errorCode: 'SEQ_CONFLICT', error: 'baseSeq 3 is not 5', details: { seq: 5 }, retryable: false });
    const busy = parseSubmitReply('intent.submit', { ok: false, errorCode: 'WRITER_BUSY', error: 'full', details: { retryable: true } });
    expect(busy.ok === false && busy.retryable).toBe(true);
  });

  it('the core\'s closing barrier is PROJECT_CLOSING, never retryable (S10)', () => {
    const r = parseSubmitReply('intent.submit', { ok: false, errorCode: 'ENGINE_BUSY', error: 'closing', details: { retryable: true, why: 'closing' } });
    expect(r).toEqual(expect.objectContaining({ ok: false, errorCode: 'PROJECT_CLOSING', retryable: false }));
    expect(r.ok === false && r.error).toBe('The project is closing; re-run against the next project only if still intended.');
  });

  it('a link drop after send is an uncertain fate, never a validation failure (S3)', () => {
    const r = parseSubmitReply('intent.submit', { ok: false, error: "socket hang up ('intent.submit' was not retried: it may already have been applied — verify state and re-issue if needed)" });
    expect(r).toEqual(expect.objectContaining({ ok: false, errorCode: 'UNCERTAIN', retryable: false }));
    const env = coreFailureResult('dsl_track_mute', r as Extract<typeof r, { ok: false }>);
    expect(env.error).toBe('write_fate_unknown');
    expect(env.remediation?.category).toBe('engine_unreachable');
    expect(env.remediation?.fix).toMatch(/Re-read the project before retrying/);
  });
});

describe('the client on the wire', () => {
  it('sends the actor, the group and baseSeq with every intent; a batch is one seq', async () => {
    const fake = installFakeCore();
    const client = makeCoreIntentClient(async () => fake);
    const r = await client.batch(
      [
        { command: 'mix.setMute', params: { strip: IDS.bass, muted: true } },
        { command: 'mix.setSolo', params: { strip: IDS.lead, soloed: true } },
      ],
      { actor: 'agent:run-1', group: 'plan:run-1', baseSeq: 3 }
    );
    expect(r).toEqual({ ok: true, data: expect.objectContaining({ seq: 4, changed: true }) });
    expect(fake.submits()).toEqual([
      {
        command: 'intent.batch',
        params: {
          intents: [
            { command: 'mix.setMute', params: { strip: IDS.bass, muted: true } },
            { command: 'mix.setSolo', params: { strip: IDS.lead, soloed: true } },
          ],
        },
        actor: 'agent:run-1',
        group: 'plan:run-1',
        baseSeq: 3,
      },
    ]);
  });

  it('never makes a data write a batch member, nor sends one with baseSeq (§8)', async () => {
    const fake = installFakeCore();
    const client = makeCoreIntentClient(async () => fake);
    const member = await client.batch(
      [
        { command: 'mix.setMute', params: { strip: IDS.bass, muted: true } },
        { command: 'entity.setData', params: { target: { kind: 'track', id: IDS.bass }, key: 'k', ref: null } },
      ],
      { actor: 'app' }
    );
    expect(member).toEqual(expect.objectContaining({ ok: false, errorCode: 'INVALID_PARAMS' }));
    expect((await client.submit({ command: 'entity.setData', params: {} }, { actor: 'app' })).ok).toBe(false);
    expect((await client.setData({ key: 'k' }, { actor: 'app', baseSeq: 3 })).ok).toBe(false);
    expect((await client.putData({ key: 'k', value: 1 }, { actor: 'app', baseSeq: 3 })).ok).toBe(false);
    expect(fake.calls).toEqual([]);
    const put = await client.putData({ target: { kind: 'track', id: IDS.bass }, key: 'sas:x/y', value: { a: 1 } }, { actor: 'plugin:sas-drum' });
    expect(put.ok).toBe(true);
    expect(fake.calls[0]).toEqual({ method: 'entity.putData', params: expect.objectContaining({ actor: 'plugin:sas-drum' }) });
  });

  it('refuses every write up front on a read-only document (nothing is sent)', async () => {
    const fake = installFakeCore(new FakeCore(), { readOnly: true, mode: 'reader', readOnlyWhy: 'formatNewer' });
    const client = makeCoreIntentClient(async () => fake);
    for (const r of [
      await client.submit({ command: 'project.setTempo', params: { bpm: 90 } }, { actor: 'app' }),
      await client.undo({ actor: 'app' }),
      await client.redo({ actor: 'app' }),
      await client.putData({ key: 'k', value: 1 }, { actor: 'app' }),
    ]) {
      expect(r).toEqual(expect.objectContaining({ ok: false, errorCode: 'READ_ONLY', details: { why: 'formatNewer' } }));
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('the close barrier (§8.1, N-1)', () => {
  afterEach(() => setCoreProjectClosing(false));

  it('refuses every write while S2 closes the project (not retryable, nothing sent)', async () => {
    const fake = installFakeCore();
    const client = makeCoreIntentClient(async () => fake);
    setCoreProjectClosing(true);
    for (const r of [
      await client.submit({ command: 'project.setTempo', params: { bpm: 90 } }, { actor: 'app' }),
      await client.putData({ key: 'k', value: 1 }, { actor: 'plugin:x' }),
      await client.setData({ key: 'k', ref: null }, { actor: 'plugin:x' }),
      await client.undo({ actor: 'app' }),
    ]) {
      expect(r).toEqual(expect.objectContaining({ ok: false, errorCode: 'PROJECT_CLOSING', retryable: false, error: 'The project is closing; re-run against the next project only if still intended.' }));
    }
    expect(fake.calls).toEqual([]);
    setCoreProjectClosing(false);
    expect((await client.submit({ command: 'project.setTempo', params: { bpm: 90 } }, { actor: 'app' })).ok).toBe(true);
  });
});

describe('the write context pins its project (re-read N9)', () => {
  it('a write after a switch to another core project is refused, nothing sent', async () => {
    const fake = installFakeCore();
    const ctx = coreWriteContextFor(LOCAL_OWNER_ACTOR, 'int_9');
    expect(ctx.projectRef).toBeDefined();
    const r = await runInCoreWrite(ctx, async () => {
      setCurrentCoreProject({ ...(coreStateOf()), id: 'core:/elsewhere/B.sasproject', path: '/elsewhere/B.sasproject' });
      return submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 90 } }]);
    });
    expect(r).toEqual(expect.objectContaining({ ok: false, errorCode: 'PROJECT_CHANGED_WHILE_WAITING', retryable: false }));
    expect(fake.calls).toEqual([]);
  });
});

describe('the write context: seqs and read-your-writes', () => {
  it('collects the seqs and returns only once the store shows the write', async () => {
    const fake = installFakeCore();
    const ctx = coreWriteContextFor(LOCAL_OWNER_ACTOR, 'int_1');
    const r = await runInCoreWrite(ctx, () => submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 96 } }]));
    expect(r.ok).toBe(true);
    expect(ctx.seqs).toEqual([4]);
    expect(peekCoreDocumentStore()?.getDocument()?.seq).toBe(4);
    expect(peekCoreDocumentStore()?.getDocument()?.project.tempo).toBe(96);
    expect(fake.submits()[0]).toEqual(expect.objectContaining({ actor: 'app', group: 'plan:call-int_1' }));
  });

  it.each(['single', 'batch', 'undo', 'redo'])('keeps a delayed %s acknowledgement out of a reopened document', async kind => {
    const fake = installFakeCore();
    const edit = { command: 'project.setTempo', params: { bpm: 96 } };
    if (kind === 'undo' || kind === 'redo') await submitCoreIntents([edit]);
    if (kind === 'redo') await stepCore(true);
    fake.publishEvents = false;
    const replacement = new FakeCore();
    replacement.seq = 50;
    const replace = () => installFakeCore(replacement);
    const submit = fake.coreIntentSubmit.bind(fake);
    const step = fake.coreIntentStep.bind(fake);
    const learned = jest.fn();
    const switchBeforeReply = () => {
      replace();
      jest.spyOn(peekCoreDocumentStore()!, 'noteReply').mockImplementation(learned);
    };
    fake.coreIntentSubmit = async params => {
      const reply = await submit(params);
      switchBeforeReply();
      return reply.ok ? { ok: true, data: { ...Object(reply.data), openEpoch: '000000000000000a' } } : reply;
    };
    fake.coreIntentStep = async (undo, params) => {
      const reply = await step(undo, params);
      switchBeforeReply();
      return reply.ok ? { ok: true, data: { ...Object(reply.data), openEpoch: '000000000000000a' } } : reply;
    };
    const ctx = coreWriteContextFor(LOCAL_OWNER_ACTOR, 'late');
    const result = await runInCoreWrite(ctx, async () => {
      if (kind === 'undo' || kind === 'redo') return stepCore(kind === 'undo');
      return submitCoreIntents(kind === 'single' ? [edit] : [edit, { command: 'mix.setMute', params: { strip: IDS.bass, muted: true } }]);
    });
    expect(result).toMatchObject({ ok: true, data: { seq: fake.seq, caughtUp: false } });
    expect(ctx.seqs).toEqual([fake.seq]);
    expect(learned).not.toHaveBeenCalled();
    expect(replacement.submits()).toEqual([]);
    expect(peekCoreDocumentStore()?.getDocument()?.project.tempo).toBe(120);
  });

  it.each(['resolve', 'timeout'])('does not trust a replacement while waiting for a sequence (%s)', async mode => {
    installFakeCore();
    const store = peekCoreDocumentStore()!;
    const resync = jest.fn(async () => undefined);
    jest.spyOn(store, 'whenAtLeast').mockImplementationOnce(async () => {
      installFakeCore();
      jest.spyOn(peekCoreDocumentStore()!, 'resync').mockImplementation(resync);
      if (mode === 'timeout') throw Error('old wait timed out');
      return peekCoreDocumentStore()!.getDocument()!;
    });
    expect(await awaitCoreSeq(6)).toBe(false);
    expect(resync).not.toHaveBeenCalled();
  });

  it('a lost event: the write still succeeds, says the view may lag, and asks for a re-read', async () => {
    const fake = installFakeCore();
    fake.publishEvents = false;
    const r = await submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 100 } }]);
    expect(r).toEqual({ ok: true, data: expect.objectContaining({ seq: 4, caughtUp: false }) });
    await peekCoreDocumentStore()?.whenIdle();
    expect(peekCoreDocumentStore()?.getDocument()?.project.tempo).toBe(100);
  });

  it('B2: never spins the main process while the store cannot catch up (timers and I/O keep running)', async () => {
    const fake = installFakeCore();
    fake.publishEvents = false;
    fake.snapshotFails = true;
    let ticks = 0;
    const tick = setInterval(() => {
      ticks++;
    }, 20);
    const started = Date.now();
    const caught = await awaitCoreSeq(9, 300);
    clearInterval(tick);
    expect(caught).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(ticks).toBeGreaterThanOrEqual(5); // the event loop ran while the write waited
  });

  it('records nothing for an unchanged value and does not wait', async () => {
    installFakeCore();
    const ctx = coreWriteContextFor(LOCAL_OWNER_ACTOR, 'int_2');
    const r = await runInCoreWrite(ctx, () => submitCoreIntents([{ command: 'mix.setMute', params: { strip: IDS.bass, muted: false } }]));
    expect(r).toEqual({ ok: true, data: expect.objectContaining({ changed: false }) });
    expect(ctx.seqs).toEqual([]);
  });

  it('awaitCoreSeq waits on the store\'s whenAtLeast', async () => {
    installFakeCore();
    const store = peekCoreDocumentStore();
    const spy = jest.spyOn(store as NonNullable<typeof store>, 'whenAtLeast');
    expect(await awaitCoreSeq(3)).toBe(true); // already there: no wait
    expect(spy).not.toHaveBeenCalled();
    expect(await awaitCoreSeq(9, 50)).toBe(false);
    expect(spy).toHaveBeenCalledWith(9, 50);
  });

  it('undo is one step over a call\'s intents, however far apart they are (S1: a plan token, not a gesture)', async () => {
    const fake = installFakeCore();
    const ctx = coreWriteContextFor(LOCAL_OWNER_ACTOR, 'int_3');
    await runInCoreWrite(ctx, async () => {
      await submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 90 } }]);
      fake.now += 5_000; // past the 1.5 s gesture window
      await submitCoreIntents([{ command: 'mix.setMute', params: { strip: IDS.bass, muted: true } }]);
    });
    const u = await stepCore(true);
    expect(u).toEqual({ ok: true, data: expect.objectContaining({ target: 5, steps: [4, 5] }) });
    expect(fake.project.tempo).toBe(120);
    expect(peekCoreDocumentStore()?.getDocument()?.project.tempo).toBe(120);
  });
});

describe('typed error mapping (§2.4, §8)', () => {
  const f = (errorCode: string, details?: unknown, retryable = false) => ({ ok: false as const, errorCode, error: `${errorCode} from the core`, details, retryable });

  it.each([
    ['SEQ_CONFLICT', 'concurrent_mutation_rejected', 'concurrent_mutation_rejected', true],
    ['PROJECT_CLOSING', 'no_project_bound', 'project_closing', false],
    ['PROJECT_CHANGED_WHILE_WAITING', 'no_project_bound', 'PROJECT_CHANGED_WHILE_WAITING', false],
    ['ENGINE_ERROR', 'engine_unreachable', 'engine_unreachable', false],
    ['REPLY_SHAPE', 'engine_unreachable', 'engine_unreachable', false],
    ['INVALID_PARAMS', 'validation_failed', 'invalid_params', false],
    ['UNCERTAIN', 'engine_unreachable', 'write_fate_unknown', false],
    ['READ_ONLY', 'unsupported_value', 'read_only_project', false],
    ['MODEL_LIMIT_EXCEEDED', 'unsupported_value', 'model_limit_exceeded', false],
    ['SCENE_IN_USE', 'clarification_needed', 'scene_in_use', false],
    ['NOTHING_TO_UNDO', 'unsupported_value', 'nothing_to_undo', false],
    ['WRITER_BUSY', 'concurrent_mutation_rejected', 'engine_busy', true],
    ['RPC_TIMEOUT', 'engine_unreachable', 'rpc_timeout', false],
    ['METHOD_NOT_FOUND', 'engine_feature_unavailable', 'engine_feature_unavailable', false],
    ['BLOB_MISSING', 'validation_failed', 'blob_missing', false],
    ['PERSIST_MISMATCH', 'validation_failed', 'persist_mismatch', false],
    ['REPLY_TOO_LARGE', 'validation_failed', 'reply_too_large', false],
    ['REQUEST_TOO_LARGE', 'validation_failed', 'request_too_large', false],
  ])('%s → %s', (code, category, error, retryable) => {
    const r = coreFailureResult('x', f(code, { seq: 5, kind: 'meta' }));
    expect(r.success).toBe(false);
    expect(r.error).toBe(error);
    expect(r.remediation?.category).toBe(category);
    expect(r.remediation?.retryable).toBe(retryable);
    expect(r.changes?.coreErrorCode).toBe(code);
  });

  it('NOT_FOUND names what the tool targeted', () => {
    expect(coreFailureResult('x', f('NOT_FOUND'), 'scene').remediation?.category).toBe('scene_not_found');
    expect(coreFailureResult('x', f('NOT_FOUND'), 'track').remediation?.category).toBe('track_not_found');
  });

  it('NS1: a NOT_FOUND for an entity (strip, track, scene) is the target\'s not-found, never a retry', () => {
    for (const kind of ['strip', 'track', 'bus', 'clip']) {
      const r = coreFailureResult('dsl_track_volume', f('NOT_FOUND', { kind, value: 'x' }), 'track');
      expect([kind, r.remediation?.category, r.remediation?.retryable]).toEqual([kind, 'track_not_found', false]);
    }
    expect(coreFailureResult('scene_set_mute', f('NOT_FOUND', { kind: 'strip' }), 'scene').remediation?.category).toBe('scene_not_found');
    expect(coreFailureResult('x', f('NOT_FOUND', { kind: 'scene' }), 'track').remediation?.category).toBe('scene_not_found');
  });

  it('NS5: an engine that is not there is engine_unreachable, never "check the values"', async () => {
    const fake = installFakeCore();
    const client = makeCoreIntentClient(async () => {
      throw new Error('Not connected');
    });
    const r = await client.submit({ command: 'project.setTempo', params: { bpm: 90 } }, { actor: 'app' });
    const env = coreFailureResult('dsl_set_tempo', r as Extract<typeof r, { ok: false }>);
    expect(env.error).toBe('engine_unreachable');
    expect(env.remediation?.fix).toMatch(/check it is running/);
    expect(fake.calls).toEqual([]);
  });

  it('a NOT_FOUND for a note (a stale remove list) is a concurrent change, retryable after a re-read (S5)', () => {
    const r = coreFailureResult('midi_write_notes', f('NOT_FOUND', { kind: 'note', value: '0/48000/36/100' }), 'clip');
    expect(r.error).toBe('concurrent_mutation_rejected');
    expect(r.remediation?.category).toBe('concurrent_mutation_rejected');
    expect(r.remediation?.retryable).toBe(true);
  });
});
