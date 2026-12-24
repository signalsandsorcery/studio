import { renderHook } from '@testing-library/react';
import { CHOOSE_A_SCENE, PRESS_AGAIN, useChosenScene, type ChosenSceneArgs } from '../useChosenScene';

const priorApi = Object.getOwnPropertyDescriptor(window, 'electronAPI');
const priorToast = window.toast;
let warning: jest.Mock, info: jest.Mock, answer: (reply: unknown) => void, ask: jest.Mock;

beforeEach(() => {
  warning = jest.fn();
  info = jest.fn();
  window.toast = { warning, info } as unknown as typeof window.toast;
  ask = jest.fn(() => new Promise(resolve => { answer = resolve; }));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { projectBinding: { getCurrentProject: ask } } });
});
afterEach(() => {
  if (priorApi) Object.defineProperty(window, 'electronAPI', priorApi); else Reflect.deleteProperty(window, 'electronAPI');
  window.toast = priorToast;
});

const chose = (active_scene_id: string | null) => ({ success: true, project: { id: 'song', active_scene_id } });
/** A page without a scene. Its reload shows what `gives` says. */
function page(gives: Partial<ChosenSceneArgs> = {}) {
  const press = jest.fn();
  const reload = jest.fn(async () => { view.rerender({ ...args, ...gives }); });
  const args: ChosenSceneArgs = { sceneId: null, toldSceneId: null, song: 'one', reload };
  const view = renderHook((now: ChosenSceneArgs) => useChosenScene(now), { initialProps: args });
  return { press, reload, view, args, run: () => view.result.current(press) };
}

describe('a press that needs a scene, on a page that knows of none', () => {
  it('takes over the scene the app has chosen, and counts once', async () => {
    const { press, reload, run } = page({ sceneId: 'new' });
    { const done = run(); answer(chose('new')); await done; }
    expect(reload).toHaveBeenCalledTimes(1);
    expect(press).toHaveBeenCalledTimes(1);
    expect(warning).not.toHaveBeenCalled();
  });

  it('says so when the app has none either', async () => {
    const { press, reload, run } = page();
    { const done = run(); answer(chose(null)); await done; }
    expect(warning.mock.calls).toEqual([[CHOOSE_A_SCENE]]);
    expect([press, reload].map(mock => mock.mock.calls.length)).toEqual([0, 0]);
  });

  it('a second press during the question belongs to the first', async () => {
    const { press, run } = page({ sceneId: 'new' });
    { const done = run(); await run(); answer(chose('new')); await done; }
    expect(ask).toHaveBeenCalledTimes(1);
    expect(press).toHaveBeenCalledTimes(1);
  });

  it('starts nothing when another song was opened meanwhile, and says to press again', async () => {
    const { press, reload, view, args, run } = page({ sceneId: 'new' });
    { const done = run(); view.rerender({ ...args, song: 'two', sceneId: 'theirs' }); answer(chose('new')); await done; }
    expect([press, reload, warning].map(mock => mock.mock.calls.length)).toEqual([0, 0, 0]);
    expect(info.mock.calls).toEqual([PRESS_AGAIN]);
  });

  it('starts nothing when another scene was chosen meanwhile, and says to press again', async () => {
    const { press, run } = page({ sceneId: 'later' });
    { const done = run(); answer(chose('new')); await done; }
    expect(press).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual([PRESS_AGAIN]);
  });

  it('can be pressed again after the app did not answer', async () => {
    const { press, run } = page({ sceneId: 'new' });
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    ask.mockRejectedValueOnce(new Error('gone'));
    await run();
    expect(warning).toHaveBeenCalledTimes(1);
    { const done = run(); answer(chose('new')); await done; }
    expect(press).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });
});

it('reads the song again at once, and once, when the deck is told to show a scene the page does not have', () => {
  const { reload, view, args } = page({ toldSceneId: 'new' });
  expect(reload).not.toHaveBeenCalled();
  view.rerender({ ...args, toldSceneId: 'new' });
  view.rerender({ ...args, toldSceneId: 'new' });
  expect(reload).toHaveBeenCalledTimes(1);
});
