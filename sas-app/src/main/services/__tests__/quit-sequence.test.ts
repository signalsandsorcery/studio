/**
 * S-244 (10-04): the quit, in an order a test pins. database.ts closed the DB from its own
 * before-quit listener — in the same synchronous dispatch where index.ts only STARTED its async
 * cleanup — so the instrument / FX capture failed at every quit since 07-04 ("Database not
 * initialized") and a quit cancelled at the save prompt left the app running with no DB. Now:
 * prompt → editors → flush → uploader → engine save → engine stop → services → DB close; a cancel
 * closes nothing. (S-591C: the capture step is gone with the retired music DB, D-672.)
 */
import { runQuitSequence, type QuitSequenceDeps } from '../quit-sequence';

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

describe('S-244: the quit sequence', () => {
  it('runs in order, the DB closing LAST (after the engine save and the engine stop)', async () => {
    const order: string[] = [];
    expect(await runQuitSequence(deps(order))).toBe('done');
    expect(order).toEqual(['prompt', 'editors', 'flush', 'uploader', 'engine-save', 'stop-engine', 'stop-services', 'close-db']);
  });

  it('Cancel at the save prompt: nothing else runs — the DB stays open, the app keeps working', async () => {
    const order: string[] = [];
    const outcome = await runQuitSequence(
      deps(order, {
        promptSaveIfDirty: async () => {
          order.push('prompt');
          return 'cancelled';
        },
      })
    );
    expect(outcome).toBe('cancelled');
    expect(order).toEqual(['prompt']);
  });

  it('saves suppressed (a degraded load): no save — the engine still stops and the DB closes', async () => {
    const order: string[] = [];
    await runQuitSequence(deps(order, { isSaveSuppressed: () => true }));
    expect(order).not.toContain('engine-save');
    expect(order.slice(-3)).toEqual(['stop-engine', 'stop-services', 'close-db']);
  });

  it('a failing step never stops the rest (each is isolated)', async () => {
    const order: string[] = [];
    await runQuitSequence(
      deps(order, {
        flushPendingSave: async () => {
          order.push('flush');
          throw new Error('engine gone');
        },
        engineSave: async () => {
          order.push('engine-save');
          return { ok: false, error: 'No file path specified for save' };
        },
      })
    );
    expect(order).toEqual(['prompt', 'editors', 'flush', 'uploader', 'engine-save', 'stop-engine', 'stop-services', 'close-db']);
  });
});
