/** @jest-environment node */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { captureCoreGenerationGuard, runInCoreGenerationGuard } from '../core-generation-guard';
import { coreState } from './fixtures/core-s4-fake-core';
import { setCurrentCoreProject } from '../core-project-state';
import { makeCoreIntentClient, _setCoreIntentClientForTests, type CoreIntentEngine } from '../core-intents';
import { makeCoreAppDataClient } from '../core-app-data';
import { CoreEntityDataWriter } from '../core-entity-data';
const tick = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
beforeEach(() => { setCurrentCoreProject(coreState()); });
afterEach(() => { setCurrentCoreProject(null); _setCoreIntentClientForTests(null); });
function deferred(): { promise: Promise<void>; release: () => void } { let release = (): void => undefined; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; }

describe('B5 guard at actual core sends and buffered panel data', () => {
  it.each(['submit', 'putData'] as const)('refuses %s after engine acquisition resumes in a reopened package', async method => {
    const gate = deferred();
    const sent = jest.fn(async () => ({ ok: true as const, data: { seq: 4, scope: [], result: {} } }));
    const engine: CoreIntentEngine = { coreIntentSubmit: sent, coreEntityPutData: sent, coreIntentStep: sent, coreIntentLog: sent };
    const client = makeCoreIntentClient(async () => { await gate.promise; return engine; });
    const result = runInCoreGenerationGuard(captureCoreGenerationGuard(), () => method === 'submit' ? client.submit({ command: 'track.remove', params: { trackId: 'synthetic' } }, { actor: 'agent' }) : client.putData({ target: { kind: 'project' }, key: 'synthetic/prompt', value: 'old' }, { actor: 'agent' }));
    setCurrentCoreProject(coreState({ openedAt: 2 })); gate.release();
    expect(await result).toMatchObject({ ok: false, error: expect.stringContaining('project changed') });
    expect(sent).not.toHaveBeenCalled();
  });
  it('refuses blob/data sends after engine acquisition resumes in a reopened package', async () => {
    const gate = deferred(); const sent = jest.fn(async () => ({ ok: true as const, data: {} }));
    const client = makeCoreAppDataClient(async () => { await gate.promise; return { coreAppDataCall: sent }; });
    const result = runInCoreGenerationGuard(captureCoreGenerationGuard(), () => client.journalPut('synthetic', { actor: 'agent' }));
    setCurrentCoreProject(coreState({ openEpoch: 'new-epoch' })); gate.release();
    expect(await result).toMatchObject({ ok: false, error: expect.stringContaining('project changed') }); expect(sent).not.toHaveBeenCalled();
  });
  it('a stale buffered value is refused; the next current-session write still succeeds', async () => {
    const timers: Array<() => void> = []; let now = 0;
    const sent = jest.fn(async () => ({ ok: true as const, data: { ref: null, seq: 4 } }));
    _setCoreIntentClientForTests(makeCoreIntentClient(async () => ({ coreIntentSubmit: sent, coreEntityPutData: sent, coreIntentStep: sent, coreIntentLog: sent })));
    const writer = new CoreEntityDataWriter({ now: () => now, setTimer: f => { timers.push(f); return f; }, clearTimer: () => undefined, notify: jest.fn(), warn: jest.fn() });
    writer.put({ kind: 'project' }, 'synthetic/prompt', 'initial'); await writer.drain();
    runInCoreGenerationGuard(captureCoreGenerationGuard(), () => writer.put({ kind: 'project' }, 'synthetic/prompt', 'stale'));
    expect(timers).toHaveLength(1);
    setCurrentCoreProject(coreState({ openedAt: 3 })); now = 500; timers.shift()!(); await writer.drain();
    expect(sent).toHaveBeenCalledTimes(1);
    runInCoreGenerationGuard(captureCoreGenerationGuard(), () => writer.put({ kind: 'project' }, 'synthetic/prompt', 'fresh'));
    now = 1000; timers.shift()!(); await writer.drain();
    expect(sent).toHaveBeenCalledTimes(2); expect(sent).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'fresh' })); writer.reset();
  });
  it('coalescing and retry keep the newest value\'s guard instead of the earlier timer context', async () => {
    const timers: Array<() => void> = []; let now = 0; let busy = true;
    const sent = jest.fn(async () => busy ? { ok: false as const, errorCode: 'ENGINE_BUSY', error: 'busy', retryable: true } : { ok: true as const, data: { ref: null, seq: 4 } });
    _setCoreIntentClientForTests(makeCoreIntentClient(async () => ({ coreIntentSubmit: sent, coreEntityPutData: sent, coreIntentStep: sent, coreIntentLog: sent })));
    const writer = new CoreEntityDataWriter({ now: () => now, setTimer: f => { timers.push(f); return f; }, clearTimer: () => undefined, notify: jest.fn(), warn: jest.fn() });
    runInCoreGenerationGuard(captureCoreGenerationGuard(), () => writer.put({ kind: 'project' }, 'synthetic/prompt', 'old'));
    await tick(); expect(timers).toHaveLength(1);
    setCurrentCoreProject(coreState({ openedAt: 4 }));
    // An ordinary current caller replaces the waiting value; it must not inherit the stale scoped guard.
    writer.put({ kind: 'project' }, 'synthetic/prompt', 'current');
    busy = false; now = 2000; timers.shift()!(); await writer.drain();
    expect(sent).toHaveBeenCalledTimes(2); expect(sent).toHaveBeenLastCalledWith(expect.objectContaining({ value: 'current' })); writer.reset();
  });
  it('a B5 replacement of an ordinary busy write retains its guard through delayed engine acquisition', async () => {
    const timers: Array<() => void> = []; const gate = deferred(); let acquiring = false, attempts = 0;
    const sent = jest.fn(async () => ({ ok: false as const, errorCode: 'ENGINE_BUSY', error: 'busy', retryable: true }));
    const engine = { coreIntentSubmit: sent, coreEntityPutData: sent, coreIntentStep: sent, coreIntentLog: sent };
    _setCoreIntentClientForTests(makeCoreIntentClient(async () => { if (++attempts > 1) { acquiring = true; await gate.promise; } return engine; }));
    const writer = new CoreEntityDataWriter({ now: () => 0, setTimer: f => { timers.push(f); return f; }, clearTimer: () => undefined, notify: jest.fn(), warn: jest.fn() });
    writer.put({ kind: 'project' }, 'synthetic/prompt', 'ordinary'); await tick();
    runInCoreGenerationGuard(captureCoreGenerationGuard(), () => writer.put({ kind: 'project' }, 'synthetic/prompt', 'B5 replacement'));
    timers.shift()!(); await tick(); expect(acquiring).toBe(true);
    setCurrentCoreProject(coreState({ openedAt: 10 })); gate.release(); await writer.drain();
    expect(sent).toHaveBeenCalledTimes(1); writer.reset();
  });

});
