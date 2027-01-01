/**
 * @jest-environment node
 *
 * Edits that an open set aside, listed and brought back by the tools the window, the chat and the CLIs use. The engine's
 * answers are those of its contract (`project.setAside.list` / `.restore`).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => { throw new Error('the shared engine was called'); }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { CORE_APP_DATA_METHODS, type CoreAppDataMethod } from '../../../services/core-app-data';
import { CORE_APP_DATA_WIRE_METHODS } from '../../../../audio-engine/engine-mixins/scene-project-midi';
import { whyItStays } from '../../../services/core-set-aside';
import { getCurrentCoreProject, setCurrentCoreProject } from '../../../services/core-project-state';
import { classifyToolForCore, CORE_ONLY_TOOLS, CORE_ROUTED_READS } from '../../tool-core-classification';
import { CORE_SET_ASIDE_TOOL_HANDLERS as tools } from '../core-set-aside-handlers';

type Answer = { ok: true; data: unknown } | { ok: false; errorCode: string; error: string; details?: unknown };
const edit = (seq: number, command: string, why?: string, needs: number[] = []): object =>
  ({ seq, at: 1_700_000_000_000 + seq, command, missing: [], needs, canRestore: why === undefined, ...(why ? { why } : {}) });
const NEW = { saved: 'trash/new', edits: [edit(4, 'audioClip.insert'), edit(5, 'mix.setLevel', 'changedSince'), edit(6, 'meta.patch', undefined, [4])], forgotten: 0 };
const OLD = { saved: 'trash/old', edits: [edit(1, 'scene.rename')], forgotten: 2 };

let fake: FakeCoreS6;
let answers: Record<string, Answer[]>;
const sent = (method: string): object[] => fake.calls.filter((c) => c.method === method).map((c) => c.params);

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  fake = installFakeCoreS6(new FakeCoreS6());
  answers = { 'project.setAside.list': [{ ok: true, data: { files: [NEW, OLD], unread: ['trash/x'], writable: true, headSeq: 9 } }], 'project.setAside.restore': [] };
  const served = fake.coreAppDataCall.bind(fake);
  fake.coreAppDataCall = (async (method: CoreAppDataMethod, params: Record<string, unknown>) => {
    const next = answers[method];
    if (!next) return served(method, params);
    fake.calls.push({ method, params });
    return next.shift() ?? { ok: false, errorCode: 'ENGINE_ERROR', error: `${method} was not expected` };
  }) as typeof fake.coreAppDataCall;
});
afterEach(() => {
  uninstallFakeCoreS6();
  jest.restoreAllMocks();
});

describe('what is set aside', () => {
  it('is told in words, with what can come back and why the rest stays', async () => {
    const r = await tools.project_set_aside_list!({});
    expect(r).toMatchObject({ success: true, message: '4 edits are set aside; 3 can come back now.', changes: { unread: 1, writable: true, restorable: 3 } });
    expect((r.changes as { sets: Array<{ edits: object[]; forgotten: number }> }).sets).toMatchObject([
      { edits: [{ seq: 4, what: 'Add audio', canRestore: true }, { seq: 5, what: 'Change volume', canRestore: false, why: 'changedSince', reason: expect.stringContaining('newer work stays') }, { what: 'Change details', needs: [4] }] },
      { edits: [{ what: 'Rename scene' }], forgotten: 2 },
    ]);
    expect(sent('project.setAside.restore')).toEqual([]);
  });

  it('an answer of another shape is a failure, never "nothing is set aside"', async () => {
    for (const data of [{}, { files: [{ saved: 'a' }] }, { files: [{ saved: 'a', edits: [{ seq: 1 }] }] }]) {
      answers['project.setAside.list'] = [{ ok: true, data }];
      expect(await tools.project_set_aside_list!({})).toMatchObject({ success: false, changes: { coreErrorCode: 'REPLY_SHAPE' } });
    }
  });

  it('a reason this app does not know yet still gets a sentence', () => expect(whyItStays('somethingNew')).toBe('It cannot come back (somethingNew).'));
});

describe('bringing it back', () => {
  const back = (restored: number[], kept: object[] = [], seq: number | null = null): Answer => ({ ok: true, data: { restored, kept, seq } });

  it('without a choice, every edit that can: the newest set first', async () => {
    answers['project.setAside.restore'] = [back([4, 6]), back([], [{ seq: 1, why: 'changedSince' }])];
    const r = await tools.project_set_aside_restore!({});
    expect(sent('project.setAside.restore')).toEqual([{ saved: 'trash/new', seqs: [4, 6], actor: 'app' }, { saved: 'trash/old', seqs: [1], actor: 'app' }]);
    expect(r).toMatchObject({ success: true, changes: { restored: [4, 6], kept: [{ seq: 1, why: 'changedSince' }] } });
    expect(r.message).toBe('Brought back 2 edits. One Undo takes them out again. 1 edit stays set aside. You changed the same thing later, and the newer work stays.');
  });

  it('announces a change only when something came back', async () => {
    answers['project.setAside.restore'] = [back([], [{ seq: 4, why: 'alreadyBack' }])];
    const r = await tools.project_set_aside_restore!({ saved: 'trash/new', seqs: [4] });
    expect(r).toMatchObject({ success: true, message: 'Nothing was brought back. 1 edit stays set aside. It is back already.' });
    expect(r.events).toBeUndefined();
    answers['project.setAside.restore'] = [back([4], [], fake.seq)];
    expect((await tools.project_set_aside_restore!({ saved: 'trash/new', seqs: [4] })).events).toMatchObject([{ type: 'project:edits-restored' }]);
  });

  it('a set that fails after another came back says so, with what is back', async () => {
    answers['project.setAside.restore'] = [back([4, 6], [], fake.seq), { ok: false, errorCode: 'ENGINE_BUSY', error: 'busy', details: { reason: 'audioClassifying', retryable: true } }];
    const r = await tools.project_set_aside_restore!({});
    expect(r).toMatchObject({ success: false, changes: { restored: [4, 6] }, events: [{ type: 'project:edits-restored' }] });
    expect(r.message).toContain('fewer edits at a time');
  });

  it.each([{ seqs: [4] }, { saved: 'trash/new', seqs: [] }, { saved: 'trash/new', seqs: ['4'] }, { saved: 7 }])('refuses %j and sends nothing', async (params) => {
    expect(await tools.project_set_aside_restore!(params)).toMatchObject({ success: false, error: 'invalid_params' });
    expect(fake.calls.filter((c) => c.method.startsWith('project.setAside'))).toEqual([]);
  });

  it('a read-only project sends nothing', async () => {
    setCurrentCoreProject({ ...getCurrentCoreProject()!, readOnly: true, readOnlyWhy: 'locked' });
    expect(await tools.project_set_aside_restore!({ saved: 'trash/new', seqs: [4] })).toMatchObject({ success: false, changes: { coreErrorCode: 'READ_ONLY' } });
    expect(sent('project.setAside.restore')).toEqual([]);
  });
});

it('both tools run on the engine\'s projects only, the list on a read-only one too, and both methods are forwarded', () => {
  for (const name of Object.keys(tools)) {
    expect(classifyToolForCore(name)).toEqual({ core: 'native', route: 'core' });
    expect(CORE_ONLY_TOOLS.has(name)).toBe(true);
  }
  expect(Object.keys(tools).map((name) => CORE_ROUTED_READS.has(name))).toEqual([true, false]);
  for (const method of ['project.setAside.list', 'project.setAside.restore']) {
    expect(CORE_APP_DATA_METHODS).toContain(method);
    expect(CORE_APP_DATA_WIRE_METHODS.has(method)).toBe(true);
  }
});
