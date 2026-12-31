import { endCopy, hearCopyNotice, whileCopying, type SavingState } from '../save-as-copy';

const answer = (data: unknown) => ({ ok: true as const, data });

describe('the copy of a Save As', () => {
  it('tells of its own progress only, and nobody of it afterwards', async () => {
    const told: SavingState[] = [];
    const notice = (cancelToken: unknown, doneBytes: unknown = 4, totalBytes: unknown = 8) => ({ kind: 'saveAsProgress', cancelToken, doneBytes, totalBytes });
    let mine = '';
    expect(await whileCopying((state) => told.push(state), async (token) => {
      mine = token;
      for (const each of [notice(token), notice('another'), notice(undefined), notice(token, 'x'), notice(token, -1), notice(token, 9)]) expect(hearCopyNotice(each)).toBe(true);
      return 7;
    })).toBe(7);
    hearCopyNotice(notice(mine));
    const at = (doneBytes: number): SavingState => ({ loading: true, saving: true, progress: { doneBytes, totalBytes: 8 } });
    expect(told).toEqual([{ loading: true, saving: true }, at(4), at(8), { loading: false }]);
    expect(hearCopyNotice({ kind: 'writeFailed' })).toBe(false);
    expect(hearCopyNotice(undefined)).toBe(false);
  });

  it('is over for the window also when the save throws', async () => {
    const told: SavingState[] = [];
    await expect(whileCopying((state) => told.push(state), async () => { throw Error('gone'); })).rejects.toThrow('gone');
    expect(told.at(-1)).toEqual({ loading: false });
  });

  it('is asked to end until the engine has it, and says when it was finished first', async () => {
    const run = (cancel: Parameters<typeof endCopy>[0]) => {
      let done: () => void = () => undefined;
      const saved = whileCopying(() => undefined, () => new Promise<void>((resolve) => { done = resolve; }));
      return { end: endCopy(cancel, 1), finish: async () => { done(); await saved; } };
    };
    const early = jest.fn().mockResolvedValueOnce(answer({ cancelled: false, why: 'notRunning' })).mockResolvedValue(answer({ cancelled: true }));
    const one = run(early);
    expect(await one.end).toEqual({ success: true, ended: true });
    expect(early).toHaveBeenCalledTimes(2);
    await one.finish();

    const two = run(async () => answer({ cancelled: false, why: 'alreadyDone' }));
    expect(await two.end).toEqual({ success: true, ended: false });
    await two.finish();

    // It never reached the engine, and is over: nothing is asked for ever.
    const three = run(async () => answer({ cancelled: false, why: 'notRunning' }));
    await three.finish();
    expect(await three.end).toEqual({ success: true, ended: false });

    const four = run(async () => ({ ok: false, errorCode: 'METHOD_NOT_FOUND', error: 'x' }));
    expect(await four.end).toEqual({ success: false, error: 'The running engine cannot end a Save As.' });
    await four.finish();
    expect(await endCopy(async () => { throw Error('not asked'); })).toEqual({ success: true, ended: false });
  });
});
