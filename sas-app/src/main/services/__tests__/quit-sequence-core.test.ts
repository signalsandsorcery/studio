/**
 * S-483 (doc 12 §2.2 Quit): with a core project open the quit asks first (the gate answers at once when all is saved), then has no pending-save flush, no capture and
 * no engine save; it closes the core project (the core commits) before the engine stops, and the DB still closes
 * last. With no core project open (or without the core deps, as before S2) the legacy order is unchanged.
 */
import { describe, expect, it } from '@jest/globals';
import { runQuitSequenceWithReport, runQuitSequence, type QuitSequenceDeps } from '../quit-sequence';

function deps(order: string[], over: Partial<QuitSequenceDeps> = {}): QuitSequenceDeps {
  const rec = (name: string) => async (): Promise<void> => {
    order.push(name);
  };
  return {
    promptSaveIfDirty: async () => {
      order.push('prompt');
      return 'saved';
    },
    closePluginEditors: rec('editors'),
    flushPendingSave: rec('flush'),
    disposeUploader: rec('uploader'),
    isSaveSuppressed: () => false,
    engineSave: async () => {
      order.push('engine-save');
      return { ok: true };
    },
    stopEngine: rec('stop-engine'),
    stopServices: rec('stop-services'),
    closeDatabase: () => {
      order.push('close-db');
    },
    log: () => undefined,
    warn: () => undefined,
    ...over,
  };
}

const LEGACY_ORDER = [
  'prompt',
  'editors',
  'flush',
  'uploader',
  'engine-save',
  'stop-engine',
  'stop-services',
  'close-db',
];

describe('S-483: the quit with a core project', () => {
  it('core project open: ask, then close it (no flush, capture or engine save), then stop, services, DB last', async () => {
    const order: string[] = [];
    const outcome = await runQuitSequence(
      deps(order, {
        isCoreProject: () => true,
        closeCoreProject: async () => {
          order.push('core-close');
          return { success: true };
        },
      })
    );
    expect(outcome).toBe('done');
    expect(order).toEqual(['prompt', 'editors', 'uploader', 'core-close', 'stop-engine', 'stop-services', 'close-db']);
  });

  it('changes that could not be saved: Cancel closes nothing; without them it quits, and may start again', async () => {
    const close = { isCoreProject: () => true, closeCoreProject: async () => ({ success: true }) };
    const order: string[] = [];
    expect(await runQuitSequenceWithReport(deps(order, { ...close, promptSaveIfDirty: async () => 'cancelled' }))).toEqual({ outcome: 'cancelled', canRestart: false });
    expect(order).toEqual([]);
    expect(await runQuitSequenceWithReport(deps([], { ...close, promptSaveIfDirty: async () => 'discarded' }))).toEqual({ outcome: 'done', canRestart: true });
    expect(await runQuitSequenceWithReport(deps([], { ...close, promptSaveIfDirty: async () => 'clean' }))).toEqual({ outcome: 'done', canRestart: false });
  });

  it('a failed or throwing core close never holds the quit', async () => {
    const order: string[] = [];
    const warnings: string[] = [];
    await runQuitSequence(
      deps(order, {
        isCoreProject: () => true,
        closeCoreProject: async () => {
          order.push('core-close');
          throw new Error('engine gone');
        },
        warn: (m: string) => warnings.push(m),
      })
    );
    expect(order.slice(-3)).toEqual(['stop-engine', 'stop-services', 'close-db']);
    expect(warnings.some((w) => w.includes('close core project'))).toBe(true);
  });

  it('S-614: a core close with saved:false is never logged as a clean commit', async () => {
    const order: string[] = [];
    const logs: string[] = [];
    const warnings: string[] = [];
    await runQuitSequence(
      deps(order, {
        isCoreProject: () => true,
        closeCoreProject: async () => ({ success: true, saved: false, message: '"Song" closed with 2 edits that could not be saved' }),
        log: (m: string) => logs.push(m),
        warn: (m: string) => warnings.push(m),
      })
    );
    expect(logs.some((l) => l.includes('closed (committed)'))).toBe(false);
    expect(warnings).toContain('[Main] Core project closed UNSAVED before shutdown: "Song" closed with 2 edits that could not be saved');
  });

  it('no core project open: exactly the legacy order (the core close is never called)', async () => {
    const order: string[] = [];
    await runQuitSequence(
      deps(order, {
        isCoreProject: () => false,
        closeCoreProject: async () => {
          order.push('core-close');
          return { success: true };
        },
      })
    );
    expect(order).toEqual(LEGACY_ORDER);
  });

  it('without the core deps (pre-S2 callers): exactly the legacy order', async () => {
    const order: string[] = [];
    await runQuitSequence(deps(order));
    expect(order).toEqual(LEGACY_ORDER);
  });

  it('a throwing core check falls back to the legacy quit', async () => {
    const order: string[] = [];
    await runQuitSequence(
      deps(order, {
        isCoreProject: () => {
          throw new Error('boom');
        },
        closeCoreProject: async () => ({ success: true }),
      })
    );
    expect(order).toEqual(LEGACY_ORDER);
  });
});

describe('restart eligibility is separate from finishing cleanup', () => {
  it.each([
    { success: false, saved: true },
    { success: true, saved: false },
    { success: true },
    { success: true, saved: true, warnings: [{ code: 'SAVE_EDITS_PENDING' }] },
  ])('withholds restart but still cleans up for %j', async close => {
    const order: string[] = [];
    const result = await runQuitSequenceWithReport(deps(order, {
      isCoreProject: () => true, closeCoreProject: async () => close,
    }));
    expect(result).toEqual({ outcome: 'done', canRestart: false });
    expect(order.slice(-3)).toEqual(['stop-engine', 'stop-services', 'close-db']);
  });

  it('keeps nonessential uploader failures separate from close and engine failures', async () => {
    const good = { isCoreProject: () => true, closeCoreProject: async () => ({ success: true, saved: true }) };
    const fail = async (): Promise<never> => { throw new Error('unavailable'); };
    const run = (o: Partial<QuitSequenceDeps>) => runQuitSequenceWithReport(deps([], { ...good, ...o }));
    expect((await run({ disposeUploader: fail })).canRestart).toBe(true);
    for (const failure of [{ closeCoreProject: fail }, { stopEngine: fail }, { stopServices: fail }, { closeDatabase: fail }]) {
      expect((await run(failure)).canRestart).toBe(false);
    }
  });

  it('requires positive save evidence on the legacy path', async () => {
    const run = (o: Partial<QuitSequenceDeps>) => runQuitSequenceWithReport(deps([], o));
    expect((await run({})).canRestart).toBe(true);
    expect((await run({ isSaveSuppressed: () => true })).canRestart).toBe(false);
    expect((await run({ engineSave: async () => ({ ok: false }) })).canRestart).toBe(false);
    expect((await run({ promptSaveIfDirty: async () => { throw new Error('prompt'); } })).canRestart).toBe(false);
    expect(await run({ promptSaveIfDirty: async () => 'cancelled' })).toEqual({ outcome: 'cancelled', canRestart: false });
  });
});
