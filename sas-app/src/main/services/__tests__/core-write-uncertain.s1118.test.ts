/**
 * @jest-environment node
 *
 * S-1118 (B1): a write, an undo or a redo whose outcome is unknown (UNCERTAIN: the link dropped after the request was
 * sent, or the call timed out) re-reads the held document before the failure is reported, so Undo/Redo and the next
 * step's target are the core's, not one step stale. A definite refusal applied nothing and reads nothing. The one
 * owner is core-write-context `resyncIfUncertain`.
 */
import { describe, it, expect, afterEach, beforeEach, jest } from '@jest/globals';

jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null) },
}));

import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { undo } from '../undo-service';
import { resyncIfUncertain, submitCoreIntents } from '../core-write-context';
import { peekCoreDocumentStore } from '../core-document-runtime';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';

const DROPPED = "socket hang up ('intent.undo' was not retried: it may already have been applied - verify state and re-issue if needed)";

/** The fake core, whose next undo or redo applies and then loses its reply. */
class DroppingStepCore extends FakeCore {
  dropNextStep = false;

  async coreIntentStep(undoing: boolean, params: Record<string, unknown>): Promise<BridgeResult<unknown>> {
    const r = await super.coreIntentStep(undoing, params);
    if (!this.dropNextStep || !r.ok) return r;
    this.dropNextStep = false;
    return { ok: false, error: DROPPED };
  }
}

let fake: DroppingStepCore;
const doc = () => peekCoreDocumentStore()?.getDocument();

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  fake = new DroppingStepCore();
  installFakeCore(fake);
});

afterEach(() => {
  uninstallFakeCore();
  jest.restoreAllMocks();
});

describe('S-1118: an UNCERTAIN outcome re-reads the document before it is reported', () => {
  it('an undo whose reply was lost: the store shows the undone step and Redo is enabled', async () => {
    expect((await submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 90 } }])).ok).toBe(true);
    expect(doc()?.project.tempo).toBe(90);
    fake.publishEvents = false; // nothing but the resync can tell the store
    fake.dropNextStep = true;
    const r = await undo();
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^UNCERTAIN/);
    expect(fake.project.tempo).toBe(120); // the core did undo it
    expect(doc()?.project.tempo).toBe(120);
    expect(r.canRedo).toBe(true);
    expect(r.canUndo).toBe((doc()?.undo.depth ?? 0) > 0);
  });

  it('a write whose reply was lost: the store shows the write', async () => {
    fake.publishEvents = false;
    fake.dropAfterSend = true;
    const r = await submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 96 } }]);
    expect(r).toMatchObject({ ok: false, errorCode: 'UNCERTAIN' });
    expect(fake.project.tempo).toBe(96);
    expect(doc()?.project.tempo).toBe(96);
  });

  it('a definite refusal reads nothing and leaves the document and its undo depth as they were', async () => {
    const store = peekCoreDocumentStore();
    const resync = jest.spyOn(store!, 'resync');
    const before = JSON.stringify(doc());
    fake.failNext = { errorCode: 'SEQ_CONFLICT', error: 'baseSeq 2 is not the document\'s seq 3', details: { seq: 3 } };
    const r = await submitCoreIntents([{ command: 'project.setTempo', params: { bpm: 100 } }]);
    expect(r).toMatchObject({ ok: false, errorCode: 'SEQ_CONFLICT' });
    expect(resync).not.toHaveBeenCalled();
    expect(JSON.stringify(doc())).toBe(before);
  });

  it('the resync is bounded: a core that cannot answer does not hold the failure back', async () => {
    jest.spyOn(peekCoreDocumentStore()!, 'resync').mockReturnValue(new Promise<void>(() => undefined));
    const order: string[] = [];
    const long = resyncIfUncertain({ ok: false, errorCode: 'UNCERTAIN' }).then(() => order.push('the usual bound'));
    await resyncIfUncertain({ ok: false, errorCode: 'UNCERTAIN' }, 50).then(() => order.push('50 ms'));
    await long;
    expect(order).toEqual(['50 ms', 'the usual bound']);
  });
});
