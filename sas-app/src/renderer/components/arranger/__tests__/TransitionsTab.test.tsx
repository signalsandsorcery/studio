/** The Transitions tab: what it shows, what it asks before it uses up the day, and what each button does. */
import React from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SceneTransitions, TransitionPair, TransitionPairList, TransitionProgress } from '../../../../shared/types/song-transitions.types';
import { TransitionsTab } from '../TransitionsTab';

const pair = (id: string, over: Partial<TransitionPair> = {}): TransitionPair => ({
  id, from: id[0].toUpperCase(), to: id[2].toUpperCase(), inSong: 1, bars: [1, 2, 4],
  proposals: [{ type: 'breakdown', bars: 2, why: 'B is emptier than A.' }, { type: 'filter-sweep', bars: 2, why: 'A sweep joins any two scenes.' }], made: [], chosen: null, ...over,
});
const made = [{ id: 't1', type: 'riser' as const, bars: 1, note: 'The hits lie up to 40 ms off the beat.' }, { id: 't2', type: 'breakdown' as const, bars: 2, changed: true as const }];

let list: TransitionPairList;
let progress: (now: TransitionProgress) => void;
let changed: () => void;
let finish: () => void;
let api: { [K in keyof SceneTransitions]: jest.Mock<SceneTransitions[K]> };
beforeEach(() => {
  list = { projectId: 'p', pairs: [pair('a>b'), pair('b>a', { inSong: 0, made, chosen: 't1' }), pair('a>c', { blocked: 'The two scenes have different time signatures.', bars: [] })], notInSong: ['Outro'], left: 7, signedIn: true };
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
    expect(within(row('B to A')).getAllByRole<HTMLInputElement>('radio').map(({ checked }) => checked)).toEqual([false, true, false]);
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
    act(() => progress({ pair: 'c>a', message: 'Waiting', done: 1, of: 2 }));
    expect(screen.getByTestId('transitions-progress').textContent).toBe('2 of 2');
    expect(within(row('C to A')).getByTestId('transition-progress').textContent).toBe('Waiting…');
    await click(screen.getByTestId('transition-cancel'));
    expect(api.stop).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(screen.queryByTestId('transition-cancel')).toBeNull();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it('makes again just the chosen ones whose scenes have changed, after it has said how many of the day that uses', async () => {
    await open();
    expect(screen.queryByTestId('transitions-make-changed')).toBeNull(); // the changed one is not chosen
    list = { ...list, pairs: [pair('a>b', { made: [{ id: 't3', type: 'riser', bars: 4, changed: true }], chosen: 't3', bars: [1, 2] }), pair('b>a', { made, chosen: 't2' }), pair('c>a')] };
    await act(async () => changed());
    await click(screen.getByTestId('transitions-make-changed'));
    expect(screen.getByTestId('transitions-ask').textContent).toMatch(/^Make 2 again\? They use 2 of your account's transitions for the day\. The older ones stay in the list\./);
    expect(api.make).not.toHaveBeenCalled();
    await click(screen.getByTestId('transitions-make-yes'));
    // Four bars do not fit there any more: the length is left to what suits.
    expect(api.make.mock.calls).toEqual([[[{ pair: 'a>b', type: 'riser' }, { pair: 'b>a', type: 'breakdown', bars: 2 }]]]);
    await act(async () => finish());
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
    await click(within(row('B to A')).getByTestId('transition-none'));
    expect(api.choose).toHaveBeenLastCalledWith('b>a', null);
    await click(within(row('B to A')).getAllByRole('radio')[2]);
    expect(api.choose).toHaveBeenLastCalledWith('b>a', 't2');
    await click(within(row('B to A')).getAllByTestId('transition-remove')[0]);
    expect(api.remove).toHaveBeenCalledWith('t1');
    list = { ...list, pairs: [pair('a>b', { chosen: 't9', made: [{ id: 't9', type: 'riser', bars: 2 }] })] };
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

  it('blocks nested Publish to Minstrel until at least one transition is selected, while keeping Export enabled', async () => {
    const onPublish = jest.fn();
    const onExport = jest.fn();
    list = { ...list, pairs: [pair('a>b', { made: [{ id: 't1', type: 'riser', bars: 2 }], chosen: null })] };
    render(<TransitionsTab transitions={api} boundProjectId="p" arrangement={{}} canExport onPublish={onPublish} onExport={onExport} />);
    await act(async () => undefined);

    expect(screen.getByTestId('publish-blocked-reason').textContent).toContain('select at least 1 transition');
    expect(screen.getByTestId<HTMLButtonElement>('arrangement-publish').disabled).toBe(true);
    expect(screen.getByTestId<HTMLButtonElement>('arrangement-export').disabled).toBe(false);
    await click(screen.getByTestId('arrangement-export'));
    expect(onExport).toHaveBeenCalledTimes(1);

    list = { ...list, pairs: [pair('a>b', { made: [{ id: 't1', type: 'riser', bars: 2 }], chosen: 't1' })] };
    await act(async () => changed());
    expect(screen.queryByTestId('publish-blocked-reason')).toBeNull();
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
        chosen: 't1',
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
            chosen: 't3',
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
          chosen: 't3',
        })],
      },
    });

    await open();
    const regenButtons = within(row('B to A')).getAllByTestId('transition-regenerate');
    await click(regenButtons[0]);
    expect(api.make).toHaveBeenCalledWith([{ pair: 'b>a', type: 'riser', bars: 1 }]);
    expect(within(row('B to A')).getByTestId('transition-fresh-hint').textContent).toContain('Preview');
    expect(within(row('B to A')).getAllByTestId('transition-selected-badge')).toHaveLength(1);

    // 4 bars no longer fits [1, 2], so bars is omitted on regenerate.
    api.make.mockResolvedValueOnce({ ok: true, data: { list, made: [] } });
    await click(within(row('B to A')).getAllByTestId('transition-regenerate')[1]);
    expect(api.make).toHaveBeenLastCalledWith([{ pair: 'b>a', type: 'breakdown' }]);
  });
});
