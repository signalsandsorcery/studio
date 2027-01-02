/** The Transitions tab: what it shows, what it asks before it uses up the day, and what each button does. */
import React from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SceneTransitions, TransitionPair, TransitionPairList, TransitionProgress } from '../../../../shared/types/song-transitions.types';
import { TransitionsTab } from '../TransitionsTab';

const pair = (id: string, over: Partial<TransitionPair> = {}): TransitionPair => ({
  id, from: id[0].toUpperCase(), to: id[2].toUpperCase(), inSong: 1, bars: [1, 2, 4],
  proposals: [{ type: 'breakdown', bars: 2, why: 'B is emptier than A.' }, { type: 'filter-sweep', bars: 2, why: 'A sweep joins any two scenes.' }], made: [], chosen: [], ...over,
});
const made = [{ id: 't1', type: 'riser' as const, bars: 1, note: 'The hits lie up to 40 ms off the beat.' }, { id: 't2', type: 'breakdown' as const, bars: 2, changed: true as const }];

let list: TransitionPairList;
let progress: (now: TransitionProgress) => void;
let changed: () => void;
let finish: () => void;
let api: { [K in keyof SceneTransitions]: jest.Mock<SceneTransitions[K]> };
beforeEach(() => {
  list = { projectId: 'p', pairs: [pair('a>b'), pair('b>a', { inSong: 0, made, chosen: ['t1'] }), pair('a>c', { blocked: 'The two scenes have different time signatures.', bars: [] })], notInSong: ['Outro'], left: 7, signedIn: true, making: [] };
  const reply = async () => ({ ok: true as const, data: list });
  api = {
    list: jest.fn<SceneTransitions['list']>(reply), choose: jest.fn<SceneTransitions['choose']>(reply), remove: jest.fn<SceneTransitions['remove']>(reply),
    make: jest.fn<SceneTransitions['make']>(() => new Promise((resolve) => { finish = () => resolve({ ok: true, data: { list, made: [] } }); })),
    stop: jest.fn<SceneTransitions['stop']>(async () => undefined), sound: jest.fn<SceneTransitions['sound']>(async () => ({ ok: true, data: new Uint8Array(44) })),
    onProgress: jest.fn<SceneTransitions['onProgress']>((callback) => { progress = callback; return () => undefined; }),
    onChanged: jest.fn<SceneTransitions['onChanged']>((callback) => { changed = callback; return () => undefined; }),
  };
  URL.createObjectURL = () => 'blob:x';
  URL.revokeObjectURL = () => undefined;
});
const open = async (project = 'p'): Promise<void> => {
  render(<TransitionsTab transitions={api} boundProjectId={project} arrangement={{}} />);
  await act(async () => undefined);
};
const row = (way: string): HTMLElement => screen.getAllByTestId('transition-pair').find((one) => one.dataset.way === way)!;
const click = (element: HTMLElement): Promise<void> => act(async () => { fireEvent.click(element); });

describe('the Transitions tab', () => {
  it('shows every way with the kind that suits its scenes, and what is chosen', async () => {
    await open();
    expect(screen.getAllByTestId('transition-pair').map((one) => one.dataset.way)).toEqual(['A to B', 'B to A', 'A to C']);
    expect(within(row('A to B')).getByTestId<HTMLSelectElement>('transition-kind').value).toBe('breakdown');
    expect(within(row('A to B')).getByTestId('transition-why').textContent).toBe('B is emptier than A.');
    expect(row('B to A').textContent).toContain('when a listener jumps');
    expect(within(row('B to A')).getAllByRole<HTMLInputElement>('checkbox').map(({ checked }) => checked)).toEqual([false, true, false]);
    expect(within(row('B to A')).getByTestId('transition-note').textContent).toContain('40 ms');
    expect(within(row('B to A')).getByTestId('transition-changed')).toBeTruthy();
    expect(row('A to C').textContent).toContain('different time signatures');
    expect(within(row('A to C')).queryByTestId('transition-make')).toBeNull();
    expect(screen.getByTestId('transitions-cost').textContent).toContain('7 left today');
    expect(screen.getByTestId('transitions-not-in-song').textContent).toContain('Outro');
  });

  it('marks a transition whose scene changes while the tab is open, once for many changes, and keeps the list when it cannot be read', async () => {
    let edited: () => void = () => undefined;
    const events = { onDomainEvent: (_: string, callback: () => void) => { edited = callback; return () => undefined; } };
    (window as unknown as { electronAPI?: object }).electronAPI = { events };
    jest.useFakeTimers();
    try {
      await open();
      expect(screen.getAllByTestId('transition-changed')).toHaveLength(1);
      list = { ...list, pairs: list.pairs.map((one) => ({ ...one, made: one.made.map((made) => ({ ...made, changed: true as const })) })) };
      const before = api.list.mock.calls.length;
      for (let i = 0; i < 20; i += 1) edited();
      await act(async () => { jest.advanceTimersByTime(300); });
      expect(api.list.mock.calls.length - before).toBe(1);
      expect(screen.getAllByTestId('transition-changed')).toHaveLength(2);
      api.list.mockResolvedValueOnce({ ok: false, error: 'no' } as never);
      edited();
      await act(async () => { jest.advanceTimersByTime(300); });
      expect(screen.getAllByTestId('transition-pair')).toHaveLength(3);
      expect(screen.queryByTestId('transition-problem')).toBeNull();
    } finally {
      jest.useRealTimers();
      delete (window as unknown as { electronAPI?: object }).electronAPI;
    }
  });

  it('makes what is missing only after it has said how many of the day that uses', async () => {
    list.pairs.push(pair('c>a'));
    await open();
    await click(screen.getByTestId('transitions-make-missing'));
    expect(screen.getByTestId('transitions-ask').textContent).toContain('They use 2 of your account');
    expect(api.make).not.toHaveBeenCalled();
    await click(screen.getByTestId('transitions-make-yes'));
    expect(api.make.mock.calls).toEqual([[[{ pair: 'a>b' }, { pair: 'c>a' }]]]);
    act(() => progress({ pair: 'a>b', message: 'Waiting', done: 0, of: 2, making: ['a>b', 'c>a'] }));
    expect(screen.getByTestId('transitions-progress').textContent).toBe('Making 2…');
    act(() => progress({ pair: 'a>b', message: '', done: 1, of: 2, making: ['c>a'] }));
    act(() => progress({ pair: 'c>a', message: 'Waiting', done: 1, of: 2, making: ['c>a'] }));
    expect(screen.getByTestId('transitions-progress').textContent).toBe('Making 1…');
    expect(within(row('A to B')).queryByTestId('transition-spinner')).toBeNull();
    expect(within(row('C to A')).getByTestId('transition-progress').textContent).toBe('Waiting…');
    await click(screen.getByTestId('transition-cancel'));
    expect(api.stop).toHaveBeenCalledTimes(1);
    act(() => progress({ pair: 'c>a', message: '', done: 1, of: 2, making: [] }));
    await act(async () => finish());
    expect(screen.queryByTestId('transition-cancel')).toBeNull();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('shows the spinner on the pressed way only: another one is pressed meanwhile, and its own end frees each', async () => {
    list.pairs.push(pair('c>a'));
    const ends: (() => void)[] = [];
    api.make.mockImplementation((wishes) => new Promise((resolve) => { ends.push(() => resolve(wishes[0].pair === 'a>b' ? { ok: false, error: 'Try again in a minute.' } : { ok: true, data: { list, made: [] } })); }));
    const [onPublish, onExport] = [jest.fn(), jest.fn()];
    render(<TransitionsTab transitions={api} boundProjectId="p" arrangement={{}} canExport onPublish={onPublish} onExport={onExport} />);
    await act(async () => undefined);
    const spinning = (): (string | undefined)[] => screen.getAllByTestId('transition-pair').filter((one) => within(one).queryByTestId('transition-spinner')).map((one) => one.dataset.way);
    const button = (way: string): HTMLButtonElement => within(row(way)).getByTestId<HTMLButtonElement>('transition-make');
    const out = (): boolean[] => ['arrangement-publish', 'arrangement-export'].map((id) => screen.getByTestId<HTMLButtonElement>(id).disabled);
    await click(button('A to B'));
    expect([spinning(), button('A to B').disabled, button('B to A').disabled, button('C to A').disabled, out()]).toEqual([['A to B'], true, false, false, [true, true]]);
    expect(within(row('C to A')).getByTestId<HTMLSelectElement>('transition-kind').disabled).toBe(false);
    expect(screen.queryByTestId('transition-stop')).toBeNull();
    await click(button('C to A'));
    expect(spinning()).toEqual(['A to B', 'C to A']);
    await click(within(row('C to A')).getByTestId('transition-stop'));
    expect(api.stop).toHaveBeenLastCalledWith('c>a');
    await act(async () => ends[0]());
    expect([spinning(), out()]).toEqual([['C to A'], [true, true]]);
    expect(within(row('A to B')).getByTestId('transition-problem').textContent).toBe('Try again in a minute.');
    await act(async () => ends[1]());
    expect([spinning(), out()]).toEqual([[], [false, false]]);
    // What went wrong with one is not wiped away by another one's end.
    expect(within(row('A to B')).getByTestId('transition-problem')).toBeTruthy();
  });

  it('opened again while some are being made, it shows which, and an older answer does not bring back one that has ended', async () => {
    list.making = ['b>a'];
    await open();
    expect(within(row('B to A')).getByTestId('transition-spinner')).toBeTruthy();
    act(() => progress({ pair: 'b>a', message: '', done: 1, of: 1, making: [] }));
    await act(async () => changed());
    expect(screen.queryByTestId('transition-spinner')).toBeNull();
  });

  it('generates all, with the kind and length of each row, and without the one that is being made', async () => {
    list.pairs.push(pair('c>a'));
    await open();
    fireEvent.change(within(row('A to B')).getByTestId('transition-kind'), { target: { value: 'riser' } });
    await click(within(row('C to A')).getByTestId('transition-make'));
    expect(screen.getByTestId('transitions-generate-all').textContent).toBe('Generate all (2)…');
    await click(screen.getByTestId('transitions-generate-all'));
    expect(screen.getByTestId('transitions-ask').textContent).toMatch(/^Make 2\? They use 2 of your account's transitions for the day\. The older ones stay in the list\./);
    expect(api.make).toHaveBeenCalledTimes(1);
    await click(screen.getByTestId('transitions-make-yes'));
    expect(api.make).toHaveBeenLastCalledWith([{ pair: 'a>b', type: 'riser', bars: 2 }, { pair: 'b>a', type: 'breakdown', bars: 2 }]);
    expect(screen.getAllByTestId('transition-spinner')).toHaveLength(3);
    expect(screen.queryByTestId('transitions-generate-all')).toBeNull();
  });

  it('with fewer left today than there are ways, the ones in the song are made first', async () => {
    list = { ...list, left: 2, pairs: [pair('a>b', { inSong: 0 }), pair('b>a'), pair('c>a')] };
    await open();
    expect(screen.queryByTestId('transitions-make-missing')).toBeNull(); // the same as all
    await click(screen.getByTestId('transitions-generate-all'));
    expect(screen.getByTestId('transitions-ask').textContent).toContain('Make 2 of the 3? They use 2 of your account\'s transitions for the day, and no more are left today.');
    await click(screen.getByTestId('transitions-make-yes'));
    expect(api.make.mock.calls[0][0].map(({ pair: id }) => id)).toEqual(['b>a', 'c>a']);
  });

  it('makes again just the chosen ones whose scenes have changed, after it has said how many of the day that uses', async () => {
    await open();
    expect(screen.queryByTestId('transitions-make-changed')).toBeNull(); // the changed one is not chosen
    list = { ...list, pairs: [pair('a>b', { made: [{ id: 't3', type: 'riser', bars: 4, changed: true }], chosen: ['t3'], bars: [1, 2] }), pair('b>a', { made, chosen: ['t2'] }), pair('c>a')] };
    await act(async () => changed());
    await click(screen.getByTestId('transitions-make-changed'));
    expect(screen.getByTestId('transitions-ask').textContent).toMatch(/^Make 2 again\? They use 2 of your account's transitions for the day\. The older ones stay in the list\./);
    expect(api.make).not.toHaveBeenCalled();
    await click(screen.getByTestId('transitions-make-yes'));
    // Four bars do not fit there any more: the length is left to what suits.
    expect(api.make.mock.calls).toEqual([[[{ pair: 'a>b', type: 'riser', instead: 't3' }, { pair: 'b>a', type: 'breakdown', bars: 2, instead: 't2' }]]]);
    await act(async () => finish());
  });

  it('when several broke off, it keeps those that were made, names the others, and makes only them, as they were wished', async () => {
    const take = (id: string) => ({ id, type: 'riser' as const, bars: 1 });
    const gets = (way: string, id: string): void => { list = { ...list, pairs: list.pairs.map((one) => (one.id === way ? { ...one, made: [...one.made, take(id)] } : one)) }; };
    // Each has an older one, so none of them is "missing".
    list = { ...list, pairs: ['a>b', 'b>a', 'c>a'].map((id, i) => pair(id, { made: [take(`old${i}`)] })) };
    api.make.mockImplementationOnce(async () => {
      gets('a>b', 'new');
      return { ok: false, error: '1 of 3 were made. The service has too much to do just now. Try again in a minute.', errorCode: 'TOO_FAST' };
    });
    await open();
    fireEvent.change(within(row('C to A')).getByTestId('transition-kind'), { target: { value: 'filter-sweep' } });
    await click(screen.getByTestId('transitions-generate-all'));
    await click(screen.getByTestId('transitions-make-yes'));
    const wished = api.make.mock.calls[0][0];
    expect(wished).toHaveLength(3);
    expect(screen.getByTestId('transition-problem').textContent).toContain('1 of 3 were made');
    expect(screen.queryByTestId('transitions-make-missing')).toBeNull();
    expect(screen.getByTestId('transitions-left').textContent).toBe('Those that were made are kept. Not made: B → A, C → A.Make the 2 left…');
    expect(screen.getAllByTestId('transition-fresh-hint')).toHaveLength(1);
    expect(within(row('A to B')).getByTestId('transition-fresh-hint')).toBeTruthy();

    await click(screen.getByTestId('transitions-make-left'));
    expect(screen.getByTestId('transitions-left').textContent).toContain('They use 2 of your account');
    expect(api.make).toHaveBeenCalledTimes(1);
    api.make.mockImplementationOnce(async () => {
      gets('b>a', 'x');
      gets('c>a', 'y');
      return { ok: true, data: { list, made: [{ pair: 'b>a', option: 'x' }, { pair: 'c>a', option: 'y' }] } };
    });
    await click(screen.getByTestId('transitions-left-yes'));
    expect(api.make.mock.calls[1][0]).toEqual(wished.slice(1));
    expect(wished[2]).toMatchObject({ pair: 'c>a', type: 'filter-sweep' });
    expect(screen.queryByTestId('transitions-left')).toBeNull();
    expect(screen.queryByTestId('transition-problem')).toBeNull();
  });

  it('while the failed one is made again, only its row works, the others can be heard, and no selection is sent', async () => {
    const take = (id: string) => ({ id, type: 'riser' as const, bars: 1 });
    list = { ...list, pairs: ['a>b', 'b>a', 'c>a'].map((id, i) => pair(id, { made: [take(`old${i}`)], chosen: [`old${i}`] })) };
    api.make.mockImplementationOnce(async () => {
      list = { ...list, pairs: list.pairs.map((one) => (one.id === 'c>a' ? one : { ...one, made: [...one.made, take(`new-${one.id}`)], chosen: [...one.chosen, `new-${one.id}`] })) };
      return { ok: false, error: '2 of 3 were made. The connection was lost.', errorCode: 'CONNECTION' };
    });
    await open();
    await click(screen.getByTestId('transitions-generate-all'));
    await click(screen.getByTestId('transitions-make-yes'));
    await click(screen.getByTestId('transitions-make-left'));
    await click(screen.getByTestId('transitions-left-yes'));
    expect(api.make.mock.calls[1][0].map((wish) => wish.pair)).toEqual(['c>a']);
    expect(screen.getAllByTestId('transition-spinner')).toHaveLength(1);
    expect(within(row('C to A')).getByTestId('transition-spinner')).toBeTruthy();
    const listen = within(row('A to B')).getAllByTestId('transition-listen')[1] as HTMLButtonElement;
    expect(listen.disabled).toBe(false);
    await click(listen);
    expect(api.sound).toHaveBeenCalledWith('new-a>b');
    expect(within(row('C to A')).getAllByTestId('transition-selected-badge')).toHaveLength(1);
    expect(api.choose).not.toHaveBeenCalled();
  });

  it('makes one of the wished kind and length, and says at its place why it could not', async () => {
    api.make.mockResolvedValueOnce({ ok: false, error: 'Try again in a minute.' });
    await open();
    fireEvent.change(within(row('A to B')).getByTestId('transition-kind'), { target: { value: 'riser' } });
    fireEvent.change(within(row('A to B')).getByLabelText(/Length/), { target: { value: '4' } });
    await click(within(row('A to B')).getByTestId('transition-make'));
    expect(api.make).toHaveBeenCalledWith([{ pair: 'a>b', type: 'riser', bars: 4 }]);
    expect(within(row('A to B')).getByTestId('transition-problem').textContent).toBe('Try again in a minute.');
  });

  it('listens, chooses, deletes, and follows what a command changed', async () => {
    await open();
    await click(within(row('B to A')).getAllByTestId('transition-listen')[1]);
    expect(api.sound).toHaveBeenCalledWith('t2');
    expect(row('B to A').querySelector('audio')?.getAttribute('src')).toBe('blob:x');
    // The one that is chosen stays beside a second one, in the order of the list, and each goes by itself.
    const boxes = () => within(row('B to A')).getAllByRole<HTMLInputElement>('checkbox');
    const toggled = async (index: number, chosen: string[]) => {
      const now = list.pairs.map((one) => (one.id === 'b>a' ? { ...one, chosen } : one));
      api.choose.mockResolvedValueOnce({ ok: true, data: { ...list, pairs: now } });
      await click(boxes()[index]);
      expect(api.choose).toHaveBeenLastCalledWith('b>a', chosen);
      expect(boxes().map(({ checked }) => checked)).toEqual([!chosen.length, chosen.includes('t1'), chosen.includes('t2')]);
      expect(Boolean(within(row('B to A')).queryByTestId('transition-several'))).toBe(chosen.length > 1);
      expect(Boolean(within(row('B to A')).queryByTestId('transition-several-hint'))).toBe(chosen.length === 1);
    };
    await toggled(2, ['t1', 't2']);
    await toggled(1, ['t2']);
    await toggled(1, ['t1', 't2']);
    await toggled(0, []);
    await toggled(2, ['t2']);
    await toggled(2, []);
    await click(within(row('B to A')).getAllByTestId('transition-remove')[0]);
    expect(api.remove).toHaveBeenCalledWith('t1');
    list = { ...list, pairs: [pair('a>b', { chosen: ['t9'], made: [{ id: 't9', type: 'riser', bars: 2 }] })] };
    await act(async () => changed());
    expect(within(row('A to B')).getAllByTestId('transition-made')).toHaveLength(1);
  });

  it('without an account nothing can be made', async () => {
    list.signedIn = false;
    await open();
    expect(screen.getByTestId('transitions-sign-in')).toBeTruthy();
    expect(screen.getByTestId<HTMLButtonElement>('transitions-make-missing').disabled).toBe(true);
    expect(within(row('A to B')).getByTestId<HTMLButtonElement>('transition-make').disabled).toBe(true);
  });
  it('of another project shows nothing', async () => {
    await open('other');
    expect(screen.queryByTestId('transition-pair')).toBeNull();
  });

  it('lets a song without a selected transition be published, and says what its listeners get', async () => {
    const onPublish = jest.fn();
    const onExport = jest.fn();
    list = { ...list, pairs: [pair('a>b', { made: [{ id: 't1', type: 'riser', bars: 2 }], chosen: [] })] };
    render(<TransitionsTab transitions={api} boundProjectId="p" arrangement={{}} canExport onPublish={onPublish} onExport={onExport} />);
    await act(async () => undefined);

    expect(screen.getByTestId('publish-without-transitions').textContent).toContain('the scenes follow each other as arranged');
    expect(screen.getByTestId<HTMLButtonElement>('arrangement-publish').disabled).toBe(false);
    expect(screen.getByTestId<HTMLButtonElement>('arrangement-export').disabled).toBe(false);
    await click(screen.getByTestId('arrangement-export'));
    expect(onExport).toHaveBeenCalledTimes(1);

    list = { ...list, pairs: [pair('a>b', { made: [{ id: 't1', type: 'riser', bars: 2 }], chosen: ['t1'] })] };
    await act(async () => changed());
    expect(screen.queryByTestId('publish-without-transitions')).toBeNull();
    expect(screen.getByTestId<HTMLButtonElement>('arrangement-publish').disabled).toBe(false);
    await click(screen.getByTestId('arrangement-publish'));
    expect(onPublish).toHaveBeenCalledTimes(1);
  });

  it('toggles preview/stop without refetching and allows only one active preview at a time', async () => {
    const playingSet = new WeakSet<HTMLMediaElement>();
    const originalPaused = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'paused');
    Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
      configurable: true,
      get(this: HTMLMediaElement) { return !playingSet.has(this); },
    });
    const playSpy = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playingSet.add(this);
      return Promise.resolve();
    });
    const pauseSpy = jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      playingSet.delete(this);
    });
    let fakeNow = 10_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      await open();
      const [firstBtn, secondBtn] = within(row('B to A')).getAllByTestId('transition-listen');
      await click(firstBtn);
      expect(api.sound).toHaveBeenCalledTimes(1);
      expect(api.sound).toHaveBeenCalledWith('t1');
      expect(firstBtn.textContent).toContain('Stop');
      expect(playSpy).toHaveBeenCalledTimes(1);
      const previewBar = within(row('B to A')).getByTestId('transition-preview-player');
      expect(within(previewBar).getByTestId('transition-preview-toggle')).toBeTruthy();
      expect(within(previewBar).getByTestId('transition-preview-time').textContent).toContain('0:00');
      expect(within(previewBar).getByTestId('transition-preview-seek')).toBeTruthy();
      expect(within(previewBar).getByTestId('transition-preview-mute')).toBeTruthy();
      expect(previewBar.querySelector('audio')?.hasAttribute('controls')).toBe(false);

      // Immediate duplicate tap (Android Chrome ghost click) must NOT stop playback.
      fakeNow += 50;
      await click(firstBtn);
      expect(pauseSpy).toHaveBeenCalledTimes(0);
      expect(firstBtn.textContent).toContain('Stop');

      // Intentional stop after the debounce window pauses cleanly.
      fakeNow += 400;
      await click(firstBtn);
      expect(pauseSpy).toHaveBeenCalledTimes(1);
      expect(firstBtn.textContent).toContain('Preview');
      expect(api.sound).toHaveBeenCalledTimes(1);

      await click(firstBtn);
      expect(api.sound).toHaveBeenCalledTimes(1);
      expect(playSpy).toHaveBeenCalledTimes(2);
      expect(firstBtn.textContent).toContain('Stop');

      const pauseCountBeforeSecond = pauseSpy.mock.calls.length;
      await click(secondBtn);
      expect(api.sound).toHaveBeenCalledWith('t2');
      expect(pauseSpy.mock.calls.length).toBeGreaterThan(pauseCountBeforeSecond);
      expect(firstBtn.textContent).toContain('Preview');
      expect(secondBtn.textContent).toContain('Stop');
    } finally {
      nowSpy.mockRestore();
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      if (originalPaused) Object.defineProperty(HTMLMediaElement.prototype, 'paused', originalPaused);
    }
  });

  it('of two selected ones only the one that is made again is replaced, and the button above makes one more beside them', async () => {
    list = { ...list, pairs: [pair('a>b'), pair('b>a', { made, chosen: ['t1', 't2'] })] };
    await open();
    expect(within(row('A to B')).getByTestId('transition-make').textContent).toBe('Generate');
    expect(within(row('B to A')).getByTestId('transition-make').textContent).toBe('Generate another');
    await click(within(row('B to A')).getAllByTestId('transition-regenerate')[1]);
    expect(api.make).toHaveBeenLastCalledWith([{ pair: 'b>a', type: 'breakdown', bars: 2, instead: 't2' }]);
    await act(async () => finish());
    await click(within(row('B to A')).getByTestId('transition-make'));
    expect(api.make.mock.calls.at(-1)![0][0]).not.toHaveProperty('instead');
    await act(async () => finish());
  });

  it('regenerates a specific take with its type and valid bars and hints to preview the new take', async () => {
    list = {
      ...list,
      pairs: [pair('b>a', {
        inSong: 0,
        bars: [1, 2],
        made: [
          { id: 't1', type: 'riser', bars: 1 },
          { id: 't2', type: 'breakdown', bars: 4 },
        ],
        chosen: ['t1'],
      })],
    };
    api.make.mockResolvedValueOnce({
      ok: true,
      data: {
        list: {
          ...list,
          pairs: [pair('b>a', {
            inSong: 0,
            bars: [1, 2],
            made: [
              { id: 't1', type: 'riser', bars: 1 },
              { id: 't2', type: 'breakdown', bars: 4 },
              { id: 't3', type: 'riser', bars: 1 },
            ],
            chosen: ['t3'],
          })],
        },
        made: [{ pair: 'b>a', option: 't3' }],
      },
    });
    api.list.mockResolvedValueOnce({ ok: true, data: list }).mockResolvedValueOnce({
      ok: true,
      data: {
        ...list,
        pairs: [pair('b>a', {
          inSong: 0,
          bars: [1, 2],
          made: [
            { id: 't1', type: 'riser', bars: 1 },
            { id: 't2', type: 'breakdown', bars: 4 },
            { id: 't3', type: 'riser', bars: 1 },
          ],
          chosen: ['t3'],
        })],
      },
    });

    await open();
    const regenButtons = within(row('B to A')).getAllByTestId('transition-regenerate');
    await click(regenButtons[0]);
    // It was selected: the new one is selected in its place.
    expect(api.make).toHaveBeenCalledWith([{ pair: 'b>a', type: 'riser', bars: 1, instead: 't1' }]);
    expect(within(row('B to A')).getByTestId('transition-fresh-hint').textContent).toContain('Preview');
    expect(within(row('B to A')).getAllByTestId('transition-selected-badge')).toHaveLength(1);

    // 4 bars no longer fits [1, 2], so bars is omitted on regenerate.
    api.make.mockResolvedValueOnce({ ok: true, data: { list, made: [] } });
    await click(within(row('B to A')).getAllByTestId('transition-regenerate')[1]);
    expect(api.make).toHaveBeenLastCalledWith([{ pair: 'b>a', type: 'breakdown' }]);
  });

  it('defaults between-scene transitions to Inpaint and Intros & Outros to Fade in / Fade out (free)', async () => {
    list = {
      ...list,
      pairs: [
        pair('a>b', {
          proposals: [
            { type: 'riser', bars: 2, why: 'Tension rises.' },
            { type: 'inpaint', bars: 2, why: 'Lyria 4 inpaints an organic bridge.' },
          ],
        }),
      ],
      ends: [
        pair('SILENCE>a', {
          from: 'Silence',
          to: 'A',
          inSong: 1,
          edge: 'intro',
          proposals: [{ type: 'inpaint', bars: 2, why: 'Composes a natural 2-bar opening into A.' }],
        }),
        pair('a>SILENCE', {
          from: 'A',
          to: 'Silence',
          inSong: 1,
          edge: 'outro',
          proposals: [{ type: 'inpaint', bars: 4, why: 'Composes a natural 4-bar resolution out of A into silence.' }],
        }),
      ],
    };
    await open();

    // Scene -> Scene always defaults to Inpaint even if another proposal stood ahead of it
    expect(within(row('A to B')).getByTestId<HTMLSelectElement>('transition-kind').value).toBe('inpaint');

    const endsSection = screen.getByTestId('transitions-ends-section');
    expect(within(endsSection).getByTestId('transitions-ends-count').textContent).toContain('Fade in / Fade out (default)');
    // Collapsed by default so scene-to-scene transitions stay front and center
    expect(within(endsSection).queryAllByTestId('transition-end-pair')).toHaveLength(0);

    // Expand Intros & Outros: both default to Fade in (default) and Fade out (default) with 0 quota and no Generate button until switched
    await click(within(endsSection).getByTestId('transitions-ends-toggle'));
    const [introRow, outroRow] = within(endsSection).getAllByTestId('transition-end-pair');
    expect(within(introRow).getByTestId<HTMLSelectElement>('transition-kind').value).toBe('fade');
    expect(within(outroRow).getByTestId<HTMLSelectElement>('transition-kind').value).toBe('fade');
    expect(within(introRow).getByTestId('transition-fade-selected').textContent).toContain('free');
    expect(within(outroRow).getByTestId('transition-fade-selected').textContent).toContain('free');
    expect(within(introRow).queryByTestId('transition-make')).toBeNull();
    expect(within(outroRow).queryByTestId('transition-make')).toBeNull();

    // Switching Silence -> A from Fade in (default) to Inpaint intro reveals Generate and updates the header action to Generate selected (1)…
    fireEvent.change(within(introRow).getByTestId('transition-kind'), { target: { value: 'inpaint' } });
    expect(within(introRow).getByTestId('transition-make')).toBeTruthy();
    const genEndsBtn = within(endsSection).getByTestId('transitions-generate-ends');
    expect(genEndsBtn.textContent).toBe('Generate selected (1)…');
    await click(genEndsBtn);
    expect(within(endsSection).getByTestId('transitions-ends-ask').textContent).toContain('Make 1');
    expect(api.make).not.toHaveBeenCalled();
    await click(within(endsSection).getByTestId('transitions-ends-make-yes'));
    expect(api.make).toHaveBeenLastCalledWith([{ pair: 'SILENCE>a', type: 'inpaint', bars: 2 }]);
    await act(async () => finish());

    // Several of one intro, like of any other way.
    list = { ...list, ends: list.ends!.map((one) => (one.edge === 'intro' ? { ...one, made, chosen: ['t1'] } : one)) };
    await act(async () => changed());
    const intro = () => within(endsSection).getAllByTestId('transition-end-pair')[0];
    await click(within(intro()).getAllByRole('checkbox')[2]);
    expect(api.choose).toHaveBeenLastCalledWith('SILENCE>a', ['t1', 't2']);
    // Without any, the song fades in again, and the row says so.
    api.choose.mockResolvedValueOnce({ ok: true, data: { ...list, ends: list.ends!.map((one) => ({ ...one, chosen: [] })) } });
    fireEvent.change(within(intro()).getByTestId('transition-kind'), { target: { value: 'fade' } });
    expect(api.choose).toHaveBeenLastCalledWith('SILENCE>a', []);
    await act(async () => undefined);
    expect(within(intro()).getByTestId('transition-fade-selected')).toBeTruthy();
    expect(within(intro()).getByTestId<HTMLInputElement>('transition-none').checked).toBe(true);
  });

  it('allows previewing saved transitions while another transition (or Generate all) is actively generating without interrupting playback', async () => {
    const playingSet = new WeakSet<HTMLMediaElement>();
    const originalPaused = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'paused');
    Object.defineProperty(HTMLMediaElement.prototype, 'paused', {
      configurable: true,
      get(this: HTMLMediaElement) { return !playingSet.has(this); },
    });
    const playSpy = jest.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      playingSet.add(this);
      return Promise.resolve();
    });
    const pauseSpy = jest.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (this: HTMLMediaElement) {
      playingSet.delete(this);
    });
    try {
      await open();
      const [firstBtn, secondBtn] = within(row('B to A')).getAllByTestId<HTMLButtonElement>('transition-listen');

      // Start previewing B to A option 1, then kick off generation on A to B — B to A preview keeps playing uninterrupted!
      await click(firstBtn);
      expect(firstBtn.textContent).toContain('Stop');
      expect(pauseSpy).toHaveBeenCalledTimes(0);

      await click(within(row('A to B')).getByTestId('transition-make'));
      expect(within(row('A to B')).getByTestId('transition-spinner')).toBeTruthy();
      expect(firstBtn.disabled).toBe(false);
      expect(secondBtn.disabled).toBe(false);
      expect(firstBtn.textContent).toContain('Stop');
      expect(pauseSpy).toHaveBeenCalledTimes(0);

      // Even while Generate all is generating new takes on B to A as well, existing takes on B to A remain previewable!
      act(() => progress({ pair: 'b>a', message: 'Waiting for the transition', done: 0, of: 2, making: ['a>b', 'b>a'] }));
      expect(within(row('B to A')).getByTestId('transition-spinner')).toBeTruthy();
      expect(secondBtn.disabled).toBe(false);
      await click(secondBtn);
      expect(api.sound).toHaveBeenCalledWith('t2');
      expect(secondBtn.textContent).toContain('Stop');

      act(() => progress({ pair: 'b>a', message: '', done: 2, of: 2, making: [] }));
      await act(async () => finish());
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      if (originalPaused) Object.defineProperty(HTMLMediaElement.prototype, 'paused', originalPaused);
    }
  });
});
