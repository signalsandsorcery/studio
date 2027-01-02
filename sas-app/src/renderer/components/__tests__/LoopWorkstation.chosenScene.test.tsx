import React from 'react';
import { act, render, fireEvent } from '@testing-library/react';
import { LoopWorkstation } from '../LoopWorkstation';
import { useConnection } from '../../contexts/ConnectionContext';
import { ToastProvider } from '../../contexts/ToastContext';
import { ToastContainer } from '../ToastContainer';
import { DeckProvider } from '../../contexts/DeckContext';
import { LoopProjectService } from '../../../music-engine/services/loop-project-service';
import { createLoopProject, createScene, type LoopProject } from '../../../music-engine/models/LoopProject';

// The app mounts BindingProvider above the workstation. Keep this isolated
// component fixture independent of the main process binding poll.
jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => ({ boundProject: { kind: 'core', projectId: 'song', bindingRevision: 'binding-1' } }),
}));

jest.mock('../../contexts/ConnectionContext');
jest.mock('../../contexts/EngineContext', () => ({
  useEngine: jest.fn(() => ({
    setTrackMute: jest.fn(),
    setTrackSolo: jest.fn(),
    setTrackVolume: jest.fn(),
    setTrackPan: jest.fn(),
    playDeck: jest.fn(),
    stopDeck: jest.fn(),
    stopAllDecks: jest.fn(),
    setDeckBPM: jest.fn(),
    refreshState: jest.fn(),
    getTrackState: jest.fn(),
    getDeckState: jest.fn(),
  })),
  useTrackState: jest.fn(() => undefined),
  useAnyTrackSoloed: jest.fn(() => false),
  useDeckState: jest.fn(() => undefined),
}));

jest.mock('../../store/hooks', () => ({
  useAppSelector: jest.fn(() => ({
    features: {},
    auth: { providerConfig: null },
  })),
  useAppDispatch: jest.fn(() => jest.fn()),
}));

jest.mock('../../contexts/AudioRoutingContext', () => ({
  useAudioRouting: jest.fn(() => ({
    config: {
      mode: 'solo',
      outputDeviceId: null,
      leftDeckAssignment: 'main',
      rightDeckAssignment: 'cue',
      transitionDeckAssignment: 'main',
      soloOutputPair: { left: 0, right: 1 },
      cueOutputPair: { left: 0, right: 1 },
      masterOutputPair: { left: 2, right: 3 },
    },
    isLoading: false,
    error: null,
    deviceCapabilities: null,
    isSoloMode: true,
    setMode: jest.fn(),
    setOutputDevice: jest.fn(),
    toggleDeckBus: jest.fn(),
    setDeckAssignment: jest.fn(),
    setSoloOutputPair: jest.fn(),
    setChannelPairs: jest.fn(),
    refreshDeviceCapabilities: jest.fn(),
  })),
  AudioRoutingProvider: ({ children }: { children: React.ReactNode }) => children,
}));


/** The workstation on a song, and what its scenes let the musician do. The service and the app behind it are stand-ins. */
const original = Object.getOwnPropertyDescriptor(window, 'electronAPI');
const priorObserver = window.IntersectionObserver;
let project: LoopProject;
let play: jest.Mock, reload: jest.Mock, ask: jest.Mock;
/** The scene the app has chosen; the page may not have read it yet. */
let chosen: string | null;

beforeEach(() => {
  window.IntersectionObserver = jest.fn().mockImplementation(() => ({ observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn() }));
  (useConnection as jest.Mock).mockReturnValue({
    isAllSystemsConnected: true, triggerConnectionFlash: jest.fn(), connectionStatus: { bridge: 'connected' },
    surgeStatus: { installed: true, loadable: true }, apiKeyStatus: 'valid',
  });
  project = createLoopProject('Fixture');
  chosen = null;
  reload = jest.fn().mockResolvedValue(undefined);
  jest.spyOn(LoopProjectService.prototype, 'getProject').mockImplementation(function (this: LoopProjectService) {
    Object.assign(this, { currentProject: project, scheduleAutoSave: jest.fn(), reloadTracks: () => reload(this) });
    return project;
  });
  play = jest.fn().mockResolvedValue({ success: true });
  ask = jest.fn(async () => ({ success: true, project: { id: project.id, active_scene_id: chosen } }));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    projectBinding: { switchActiveScene: jest.fn().mockResolvedValue(true), getCurrentProject: ask },
    deck: { play, setActiveScene: jest.fn().mockResolvedValue({ success: true }), list: jest.fn().mockResolvedValue({ success: false }),
      onPhaseUpdate: jest.fn(), onLoopBoundary: jest.fn() },
    transition: { list: jest.fn().mockResolvedValue({ success: true, transitions: [] }) },
    pluginManager: { list: jest.fn().mockResolvedValue([]) },
    pluginHost: { invoke: jest.fn().mockResolvedValue([]), subscribe: jest.fn().mockReturnValue(() => {}) },
  } });
});
afterEach(() => {
  jest.restoreAllMocks();
  window.IntersectionObserver = priorObserver;
  if (original) Object.defineProperty(window, 'electronAPI', original); else Reflect.deleteProperty(window, 'electronAPI');
});

const settle = (ms = 50): Promise<void> => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function open() {
  const view = render(<ToastProvider><ToastContainer /><DeckProvider playbackOwner={75}><LoopWorkstation deckId="left" /></DeckProvider></ToastProvider>);
  await settle();
  const header = view.getByTestId('accordion-header-chords');
  if (header.getAttribute('aria-expanded') !== 'true') fireEvent.click(header);
  await settle();
  return view;
}

describe('a song without a chosen scene', () => {
  beforeEach(() => { project.scenes = []; project.activeSceneId = undefined as never; });

  it('Play says to choose one when the app has none, and starts nothing', async () => {
    const view = await open();
    ask.mockClear();
    fireEvent.click(view.getByTestId('deck-play-button'));
    await settle();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(view.getByText('Choose a scene first')).toBeTruthy();
    expect(play).not.toHaveBeenCalled();
  });

  it('Play takes over a scene the app has already chosen and plays it, once for two presses', async () => {
    const scene = createScene('Made by an agent', 0, project.id, []);
    chosen = scene.id;
    reload.mockImplementation(async (service: LoopProjectService) => {
      project.scenes = [scene];
      project.activeSceneId = scene.id;
      act(() => { service.emit('project-updated', project); });
    });
    const view = await open();
    fireEvent.click(view.getByTestId('deck-play-button'));
    fireEvent.click(view.getByTestId('deck-play-button'));
    for (let i = 0; i < 20 && play.mock.calls.length === 0; i++) await settle(20);
    await settle();
    expect(play).toHaveBeenCalledTimes(1);
    expect(play.mock.calls[0][1]).toBe(scene.id);
    expect(view.queryByText('Choose a scene first')).toBeNull();
  });

  it('the contract offers the scenes in place of its controls', async () => {
    const view = await open();
    expect(view.getByTestId('select-scene-link-chords')).toBeTruthy();
    expect(view.queryByTestId('contract-description-input')).toBeNull();
  });
});

it('the description box holds the words of the scene that is shown, and is empty for one without', async () => {
  const [first] = project.scenes;
  const second = createScene('Second', 1, project.id, project.scenes);
  project.scenes.push(second);
  first.contractPrompt = 'dark drum and bass';
  project.activeSceneId = first.id;
  const view = await open();
  const words = () => (view.getByTestId('contract-description-input') as HTMLInputElement).value;
  expect(words()).toBe('dark drum and bass');
  const header = view.getByTestId('accordion-header-scenes');
  if (header.getAttribute('aria-expanded') !== 'true') fireEvent.click(header);
  fireEvent.click(view.container.querySelector(`[data-scene-id="${second.id}"]`)!);
  await settle(250);
  const chords = view.getByTestId('accordion-header-chords');
  if (chords.getAttribute('aria-expanded') !== 'true') fireEvent.click(chords);
  await settle();
  expect(words()).toBe('');
});

describe('a described scene takes its first name from the description', () => {
  const saved = jest.fn().mockResolvedValue({ success: true });
  const named = jest.fn(async (_id: string, displayName: string) => ({ success: true, displayName }));
  async function describeScene(words: string): Promise<void> {
    saved.mockClear();
    named.mockClear();
    const api = window.electronAPI as unknown as Record<string, Record<string, unknown>>;
    Object.assign(api, {
      contractPrompt: { generate: jest.fn().mockResolvedValue({ success: true,
        parameters: { bpm: project.tempo, key: { tonic: 'D', mode: 'minor' }, style: 'dub', genre: 'dub' },
        chords: ['D:min', 'G:min', 'A:min', 'D:min'] }) },
      loopProject: { updateSceneDisplayName: named },
      undo: { undo: jest.fn().mockResolvedValue({ ok: true }) },
    });
    api.projectBinding.saveSceneContractPrompt = saved;
    jest.spyOn(LoopProjectService.prototype, 'updateChordProgression').mockResolvedValue(undefined as never);
    api.deck.getBpmLockStatus = jest.fn().mockResolvedValue({ success: true, locked: false });
    project.activeSceneId = project.scenes[0].id;
    const view = await open();
    fireEvent.change(view.getByTestId('contract-description-input'), { target: { value: words } });
    fireEvent.click(view.getByTestId('contract-description-submit'));
    for (let i = 0; i < 20 && saved.mock.calls.length === 0; i++) await settle(20);
    await settle();
    expect(saved).toHaveBeenCalledWith(project.scenes[0].id, words, expect.any(String));
  }

  it.each([['dark and slow dub for a long rainy night', 'dark and slow dub'], ['rainy   night', 'rainy night'], ['dub', 'dub']])('%s: %s', async (words, name) => {
    project.scenes[0].displayName = undefined;
    await describeScene(words);
    expect(named.mock.calls.map(call => call.slice(0, 2))).toEqual([[project.scenes[0].id, name]]);
  });

  it('and keeps the name the musician gave it', async () => {
    project.scenes[0].displayName = 'Night';
    await describeScene('dark and slow dub');
    expect(named).not.toHaveBeenCalled();
  });
});

it('Play in a scene that was deleted before the page has read the song again says to choose one', async () => {
  // The app's own answer for a scene that is gone (core-deck-play.test.ts); the page still shows the scene.
  play.mockResolvedValue({ success: false, code: 'SCENE_GONE', error: 'Scene not found in the open project: 4c1f' });
  const view = await open();
  fireEvent.click(view.getByTestId('deck-play-button'));
  await settle();
  expect(play).toHaveBeenCalledTimes(1);
  expect(view.getByText('Choose a scene first')).toBeTruthy();
  expect(view.queryByText(/Playback Failed|4c1f/)).toBeNull();
});

it.each([['Engine connection retired'], [undefined]])('a Play that is refused is always told, in plain words: %s', async (error) => {
  play.mockResolvedValue({ success: false, error });
  const view = await open();
  fireEvent.click(view.getByTestId('deck-play-button'));
  await settle();
  expect(view.getByText('Playback Failed')).toBeTruthy();
  expect(view.queryByText(/connection retired/)).toBeNull();
});

describe.each([['Desktop', false], ['Web', true]])('a scene chosen while another choice is under way, on %s', (_host, web) => {
  let answers: Array<(accepted: boolean) => void>;
  let error: jest.SpyInstance;
  beforeEach(() => {
    Object.assign(window.electronAPI!, { __isBrowserShim: web });
    project.scenes = ['Verse', 'Chorus', 'Bridge'].map((name, i) => createScene(name, i, project.id, []));
    chosen = project.activeSceneId = project.scenes[0].id;
    answers = [];
    const switchActiveScene = jest.fn(() => new Promise<boolean>(resolve => { answers.push(resolve); }));
    Object.assign(window.electronAPI!.projectBinding!, { switchActiveScene });
    error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  const failures = (): unknown[] => error.mock.calls.filter(([text]) => String(text).includes('Failed to switch scene'));

  it('gives way to the newer click without a word', async () => {
    const view = await open();
    const scenes = view.getAllByTestId('vertical-scene-nav-scene');
    fireEvent.click(scenes[1]!);
    await settle();
    fireEvent.click(scenes[2]!);
    await settle();
    expect(answers).toHaveLength(2);
    answers[0]!(true); answers[1]!(true);
    await settle();
    expect(project.activeSceneId).toBe(project.scenes[2]!.id);
    expect(failures()).toEqual([]);
    expect(view.queryByText('One moment')).toBeNull();
  });

  it('is told when no newer click took its place', async () => {
    const view = await open();
    fireEvent.click(view.getAllByTestId('vertical-scene-nav-scene')[1]!);
    await settle();
    project.scenes = project.scenes.filter((_, i) => i !== 1); // an agent deleted it meanwhile
    answers[0]!(true);
    await settle();
    expect(failures()).toEqual([]);
    expect(view.getByText('One moment')).toBeTruthy();
  });
});

describe('a scene that is not deleted', () => {
  it.each([
    ['refused', () => Promise.resolve({ success: false, error: "'scene_delete' refused by the project: An undo is waiting; retry the data write" })],
    ['thrown', () => Promise.reject(new Error('A project operation is in flight; retry'))],
  ])('says why: %s', async (_how, answer) => {
    project.scenes = [createScene('Verse', 0, project.id, []), createScene('Chorus', 1, project.id, [])];
    project.activeSceneId = project.scenes[0].id;
    chosen = project.activeSceneId;
    const deleteScene = jest.fn(answer);
    Object.assign(window.electronAPI!.projectBinding!, { deleteScene });
    const view = await open();
    fireEvent.click(view.getByTestId('vertical-scene-nav-delete-btn'));
    fireEvent.click(view.getByTestId('scene-delete-confirm-confirm'));
    await settle();
    expect(deleteScene).toHaveBeenCalledWith(project.scenes[0].id);
    expect(view.getByText('The scene was not deleted')).toBeTruthy();
    expect(view.getByText('The project is busy with something else just now. Try again in a moment.')).toBeTruthy();
  });
});
