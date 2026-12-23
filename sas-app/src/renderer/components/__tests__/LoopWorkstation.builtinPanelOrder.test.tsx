/**
 * Tests that LoopWorkstation renders the built-in plugin accordion sections in
 * the order reported by `window.electronAPI.pluginManager.list()` (which the
 * registry sorts by sortOrder — the user's Settings → Plugins ▲/▼ choice,
 * persisted in plugin_panel_order), rather than in fixed JSX position.
 *
 * Also locks in the defensive merge: any built-in panel the registry does not
 * report keeps rendering, appended after the reported ones in default order.
 */

import React from 'react';
import { render, waitFor, act, fireEvent, screen } from '@testing-library/react';
import { LoopWorkstation } from '../LoopWorkstation';
import { useConnection } from '../../contexts/ConnectionContext';
import { useDeck } from '../../contexts/DeckContext';
import { LoopProjectService } from '../../../music-engine/services/loop-project-service';
import { generateChordProgression } from '../../../music-engine/services/chord-progression-generator';

let mockOpening = 'binding-1';
jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => ({ boundProject: { kind: 'core', projectId: 'test-project', bindingRevision: mockOpening } }),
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
jest.mock('../../contexts/DeckContext', () => ({
  useDeck: jest.fn(() => ({
    leftDeck: { deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false },
    setDeckScene: jest.fn(),
    setDeckOutput: jest.fn(),
    setDeckPlaying: jest.fn(),
    getDeck: jest.fn(() => ({ deckId: 'left', selectedSceneId: null, selectedOutputDeviceId: null, isPlaying: false })),
    isSceneOnDeck: jest.fn(() => null),
    initializeDeckScenes: jest.fn(),
  })),
  DeckProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../store/hooks', () => ({
  useAppSelector: jest.fn(() => ({
    features: {},
    auth: { providerConfig: null },
  })),
  useAppDispatch: jest.fn(() => jest.fn()),
}));
jest.mock('../../../music-engine/services/chord-progression-generator');
jest.mock('../../services/apiKeyValidator', () => ({ APIKeyValidator: jest.fn() }));
jest.mock('../../contexts/ToastContext', () => ({
  useToast: jest.fn(() => ({
    toasts: [],
    showToast: jest.fn(),
    hideToast: jest.fn(),
    clearAllToasts: jest.fn(),
  })),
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

interface PluginInfoFixture {
  id: string;
  displayName: string;
  version: string;
  description: string;
  generatorType: string;
  status: string;
  enabled: boolean;
  sortOrder: number;
  builtIn: boolean;
  capabilities: Record<string, unknown>;
  rendererUrl: null;
  sourceUrl: null;
  installMethod: string;
}

function makeBuiltinFixture(id: string, enabled: boolean, sortOrder: number): PluginInfoFixture {
  return {
    id,
    displayName: id,
    version: '1.0.0',
    description: '',
    generatorType: 'midi',
    status: enabled ? 'active' : 'disabled',
    enabled,
    sortOrder,
    builtIn: true,
    capabilities: {},
    rendererUrl: null,
    sourceUrl: null,
    installMethod: 'builtin',
  };
}

function setupElectronAPI(pluginList: PluginInfoFixture[]): jest.Mock {
  const listMock = jest.fn().mockResolvedValue(pluginList);
  const electronAPI = {
    projectBinding: {
      getCurrentProject: jest.fn().mockResolvedValue({
        project: {
          id: 'test-project',
          scenes: [{ id: 'scene1', name: 'Scene 1', position: 0 }],
          activeSceneId: 'scene1',
          currentLoop: {
            chordProgression: { key: { tonic: 'C', mode: 'major' }, chords: ['C', 'F', 'G', 'C'] },
            tracks: [],
          },
          tempo: 120,
        },
      }),
      deleteScene: jest.fn().mockResolvedValue({ success: true, newActiveSceneId: 'scene1' }),
    },
    mcp: { execute: jest.fn().mockResolvedValue({ success: true }) },
    transition: {
      list: jest.fn().mockResolvedValue({ success: true, transitions: [] }),
      delete: jest.fn().mockResolvedValue({ success: true }),
      loadToEngine: jest.fn().mockResolvedValue({ success: true }),
    },
    pluginHost: {
      invoke: jest.fn().mockImplementation((_pluginId: string, method: string) => {
        if (method === 'getPluginTracks') return Promise.resolve([]);
        if (method === 'getAllSceneData' || method === 'settings.getAll') return Promise.resolve({});
        return Promise.resolve(undefined);
      }),
      subscribe: jest.fn().mockReturnValue(() => {}),
    },
    pluginManager: { list: listMock },
  };
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = electronAPI;
  return listMock;
}

/** Document-order list of built-in panel section testids currently rendered. */
function renderedPanelTestIds(): string[] {
  // Scenes ('accordion-section-scenes') and Contract ('accordion-section-chords')
  // are platform sections pinned ahead of the plugin panels — exclude them so
  // assertions read as pure panel order.
  return Array.from(document.querySelectorAll('[data-testid^="accordion-section-"]'))
    .map((el) => el.getAttribute('data-testid') as string)
    .filter((id) => id !== 'accordion-section-scenes' && id !== 'accordion-section-chords');
}

describe('LoopWorkstation built-in panel order', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (useConnection as jest.Mock).mockReturnValue({
      isAllSystemsConnected: true,
      triggerConnectionFlash: jest.fn(),
      connectionStatus: { bridge: 'connected' },
      surgeStatus: { installed: true, loadable: true, checking: false, installing: false },
      apiKeyStatus: 'valid',
      installProgress: '',
      flashTrigger: 0,
    });
    (generateChordProgression as jest.Mock).mockReturnValue({
      key: { tonic: 'C', mode: 'major' },
      chords: ['C', 'F', 'G', 'C'],
    });
  });

  afterEach(() => { jest.restoreAllMocks(); });

  it('S-1115: a quiet opening change requests a fresh snapshot once', async () => {
    setupElectronAPI([]);
    mockOpening = 'binding-1';
    const view = render(<LoopWorkstation />);
    const reload = jest.spyOn(LoopProjectService.prototype, 'reloadTracks').mockResolvedValue(undefined);
    mockOpening = 'binding-2';
    await act(async () => { view.rerender(<LoopWorkstation />); });
    await act(async () => { view.rerender(<LoopWorkstation />); });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each(['reopen', 'undo', 'unmount', 'meter', 'replacement', 'stable'])('guards bar replies on %s', async mode => {
    setupElectronAPI([]);
    mockOpening = 'binding-1';
    const mirror = jest.spyOn(LoopProjectService.prototype, 'updateSceneBars');
    const replies: Array<(value: unknown) => void> = [];
    const setBars = jest.fn(() => new Promise(r => { replies.push(r); }));
    const setTimeSignature = jest.fn().mockResolvedValue({ success: true, timeSignature: '3/4' });
    Object.assign(window.electronAPI, { scene: { setBars, setTimeSignature } });
    const view = render(<LoopWorkstation />);
    fireEvent.click(await screen.findByTestId('scene-bars-option-16'));
    expect(setBars).toHaveBeenCalledTimes(1);
    if (mode === 'reopen') {
      mockOpening = 'binding-2';
      view.rerender(<LoopWorkstation />);
    } else if (mode === 'replacement') {
      fireEvent.click(screen.getByTestId('scene-bars-option-8'));
      await act(async () => { replies[1]({ success: true }); });
    } else if (mode === 'meter') {
      fireEvent.change(screen.getByTestId('scene-timesig-select'), { target: { value: '3/4' } });
    } else if (mode === 'unmount') view.unmount();
    else if (mode === 'undo') fireEvent(window, new Event('edit:undo'));
    await act(async () => { replies[0]({ success: true }); });
    expect(mirror.mock.calls.map(([, value]) => value))
      .toEqual(mode === 'stable' ? [16] : mode === 'replacement' ? [8] : []);
  });

  it.each([true, false])('a new length of a described scene with tracks composes no chords; it tells of cleared ones: %s', async cleared => {
    setupElectronAPI([]);
    const project = { id: 'test-project', name: 'Song', activeSceneId: 'scene1', tempo: 120, scenes: [{
      id: 'scene1', name: 'Scene 1', bars: 4, contractPrompt: 'dark minor groove',
      chordProgression: { key: { tonic: 'A', mode: 'minor' }, chords: ['A:min'], barsPerChord: 1, locked: true },
    }], currentLoop: { bars: 4, tracks: [{ id: 't1', name: 'Kick', sceneId: 'scene1', ui: {} }] } };
    const setBars = jest.fn().mockResolvedValue({ success: true, bars: 8, chordProgressionCleared: cleared });
    const generate = jest.fn().mockResolvedValue({ success: false, error: 'not expected' });
    const info = jest.fn();
    Object.assign(window, { toast: { info, warning: jest.fn(), error: jest.fn(), success: jest.fn() } });
    Object.assign(window.electronAPI, { scene: { setBars }, contractPrompt: { generate } });
    jest.spyOn(LoopProjectService.prototype, 'getProject').mockReturnValue(project as unknown as ReturnType<LoopProjectService['getProject']>);
    const deck = { deckId: 'left', selectedSceneId: 'scene1', selectedOutputDeviceId: null, isPlaying: false };
    const decks = (useDeck as jest.Mock).getMockImplementation() as () => object;
    (useDeck as jest.Mock).mockImplementation(() => ({ ...decks(), leftDeck: deck, getDeck: () => deck }));
    render(<LoopWorkstation deckId="left" />);
    const eight = await screen.findByTestId('scene-bars-option-8');
    expect(eight).toHaveProperty('disabled', false);
    await act(async () => { fireEvent.click(eight); });
    expect(setBars).toHaveBeenCalledWith('scene1', 8);
    expect(generate).not.toHaveBeenCalled();
    expect(info.mock.calls).toEqual(cleared ? [['Bars Updated', 'Chords cleared for the new length. Undo brings them back.']] : []);
    (useDeck as jest.Mock).mockImplementation(decks);
  });

  it.each(['reopen', 'undo', 'redo', 'unmount', 'replacement', 'stable'])('guards direct meter replies on %s', async mode => {
    setupElectronAPI([]);
    mockOpening = 'binding-1';
    const replies: Array<(value: unknown) => void> = [];
    const mirror = jest.spyOn(LoopProjectService.prototype, 'updateSceneTimeSignature');
    const setTimeSignature = jest.fn(() => new Promise(r => { replies.push(r); }));
    Object.assign(window.electronAPI, { scene: { setTimeSignature } });
    const view = render(<LoopWorkstation />);
    const picker = await screen.findByTestId('scene-timesig-select');
    fireEvent.change(picker, { target: { value: '3/4' } });
    expect(setTimeSignature).toHaveBeenCalledTimes(1);
    if (mode === 'reopen') {
      mockOpening = 'binding-2';
      view.rerender(<LoopWorkstation />);
    } else if (mode === 'replacement') {
      fireEvent.change(picker, { target: { value: '6/8' } });
      await act(async () => { replies[1]({ success: true, timeSignature: '6/8' }); });
    } else if (mode === 'unmount') view.unmount();
    else if (mode !== 'stable') {
      fireEvent(window, new Event('edit:' + mode));
    }
    await act(async () => { replies[0]({ success: true, timeSignature: '3/4', chordProgressionCleared: true }); });
    const expected = mode === 'stable' ? ['3/4'] : mode === 'replacement' ? ['6/8'] : [];
    expect(mirror.mock.calls.map(([, value]) => value)).toEqual(expected);
  });

  it.each(['reopen', 'undo', 'unmount', 'stable'])('checks late contract result on %s', async mode => {
    setupElectronAPI([]);
    mockOpening = 'binding-1';
    let resolve!: (value: unknown) => void;
    const generate = jest.fn(() => new Promise(r => { resolve = r; }));
    const setBars = jest.fn().mockResolvedValue({ success: false });
    Object.assign(window.electronAPI, { contractPrompt: { generate }, scene: { setBars } });
    const view = render(<LoopWorkstation />);
    const input = await screen.findByTestId('contract-description-input');
    fireEvent.change(input, { target: { value: 'eight bars' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(generate).toHaveBeenCalledTimes(1);
    if (mode === 'reopen') {
      mockOpening = 'binding-2';
      view.rerender(<LoopWorkstation />);
    } else if (mode === 'undo') {
      fireEvent(window, new Event('edit:undo'));
    } else if (mode === 'unmount') view.unmount();
    await act(async () => { resolve({ success: true, parameters: { bpm: 120 }, chords: ['C:maj'], effectiveBars: 8 }); });
    expect(setBars).toHaveBeenCalledTimes(mode === 'stable' ? 1 : 0);
  });

  it.each([
    ['a history that was cut', { ok: false, error: 'nothing_to_undo', notice: 'The older steps are no longer kept.' }, [['Nothing to undo', 'The older steps are no longer kept.']], 0],
    ['an empty history', { ok: false, error: 'nothing_to_undo' }, [], 0],
    ['a refusal', { ok: false, error: 'WRITER_BUSY: busy' }, [], 1],
  ])('Undo with %s says what the musician needs to know', async (_what, reply, told, failed) => {
    setupElectronAPI([]);
    const toast = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), success: jest.fn() };
    Object.assign(window, { toast });
    Object.assign(window.electronAPI, { undo: { undo: jest.fn().mockResolvedValue(reply), redo: jest.fn() } });
    render(<LoopWorkstation />);
    await act(async () => { fireEvent(window, new Event('edit:undo')); });
    expect(toast.info.mock.calls).toEqual(told);
    expect(toast.error).toHaveBeenCalledTimes(failed);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('does not clear progress from a replacement request for the same scene', async () => {
    setupElectronAPI([]);
    mockOpening = 'binding-1';
    const replies: Array<(value: unknown) => void> = [];
    const generate = jest.fn(() => new Promise(r => { replies.push(r); }));
    const setBars = jest.fn().mockResolvedValue({ success: false });
    Object.assign(window.electronAPI, { contractPrompt: { generate }, scene: { setBars } });
    const view = render(<LoopWorkstation />);
    const submit = async (): Promise<void> => {
      const input = await screen.findByTestId('contract-description-input');
      fireEvent.change(input, { target: { value: 'eight bars' } });
      fireEvent.keyDown(input, { key: 'Enter' });
    };
    await submit();
    mockOpening = 'binding-2';
    view.rerender(<LoopWorkstation />);
    await submit();
    const result = { success: true, parameters: { bpm: 120 }, chords: ['C:maj'], effectiveBars: 8 };
    expect(replies).toHaveLength(2);
    await act(async () => replies[0](result));
    expect(screen.getByTestId('contract-regenerating')).toBeTruthy();
    expect(setBars).not.toHaveBeenCalled();
    await act(async () => replies[1](result));
    expect(setBars).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('contract-regenerating')).toBeNull();
  });

  it('does not continue to a meter write after ownership changes during a bar write', async () => {
    setupElectronAPI([]);
    mockOpening = 'binding-1';
    const generate = jest.fn().mockResolvedValue({
      success: true, parameters: { bpm: 120 }, chords: ['C:maj'], effectiveBars: 8, effectiveTimeSignature: '3/4',
    });
    let answer!: (value: unknown) => void;
    const setBars = jest.fn(() => new Promise(r => { answer = r; }));
    const mirror = jest.spyOn(LoopProjectService.prototype, 'updateSceneTimeSignature');
    const setTimeSignature = jest.fn();
    Object.assign(window.electronAPI, { contractPrompt: { generate }, scene: { setBars, setTimeSignature } });
    const view = render(<LoopWorkstation />);
    const input = await screen.findByTestId('contract-description-input');
    fireEvent.change(input, { target: { value: 'eight bars in 3/4' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(setBars).toHaveBeenCalledTimes(1));
    mockOpening = 'binding-2';
    view.rerender(<LoopWorkstation />);
    await act(async () => answer({ success: true }));
    expect(setTimeSignature).not.toHaveBeenCalled();
  });

  it('renders panels in the order reported by pluginManager.list()', async () => {
    // A customized order: chat first, then loops, then synth — the reverse of
    // their default relative positions. Only these three enabled keeps the
    // assertion small.
    const listMock = setupElectronAPI([
      makeBuiltinFixture('@signalsandsorcery/chat-panel', true, 0),
      makeBuiltinFixture('@signalsandsorcery/loops', true, 1),
      makeBuiltinFixture('@signalsandsorcery/synth-generator', true, 2),
      makeBuiltinFixture('@signalsandsorcery/drum-generator', false, 3),
      makeBuiltinFixture('@signalsandsorcery/instrument-generator', false, 4),
      makeBuiltinFixture('@signalsandsorcery/bass-generator', false, 5),
      makeBuiltinFixture('@signalsandsorcery/ensemble-generator', false, 6),
      makeBuiltinFixture('@signalsandsorcery/arp-generator', false, 7),
      makeBuiltinFixture('@signalsandsorcery/pad-generator', false, 8),
      makeBuiltinFixture('@signalsandsorcery/stems', false, 9),
      makeBuiltinFixture('@signalsandsorcery/recorder', false, 10),
      makeBuiltinFixture('@signalsandsorcery/animate', false, 11),
      makeBuiltinFixture('@signalsandsorcery/mix-assets', false, 12),
    ]);

    render(<LoopWorkstation />);

    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() => {
      expect(renderedPanelTestIds()).toEqual([
        'accordion-section-chat',
        'accordion-section-samples',
        'accordion-section-synths',
      ]);
    });
  });

  it('appends panels missing from the registry response after the reported ones, in default order', async () => {
    // Registry reports only chat (first). The other enabled-by-default panels
    // must still render, in their default relative order, after it.
    const listMock = setupElectronAPI([
      makeBuiltinFixture('@signalsandsorcery/chat-panel', true, 0),
    ]);

    render(<LoopWorkstation />);

    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() => {
      expect(renderedPanelTestIds()).toEqual([
        'accordion-section-chat',
        // Default order for the unreported rest; stems/recorder, animate and
        // mix-assets stay hidden because their default enabled state is false
        // (S-600: mix-assets' first-paint default now mirrors src/plugins/index.ts),
        // while loops (samples) ships enabled since 2026-09-20. (Chat's own
        // default is false too, but the registry reported it enabled here, and
        // a reported value always wins.)
        'accordion-section-drums',
        'accordion-section-instruments',
        'accordion-section-synths',
        'accordion-section-bass',
        'accordion-section-ensemble',
        'accordion-section-arp',
        'accordion-section-pads',
        'accordion-section-samples',
      ]);
    });
  });

  it('S-600: a remembered open Mix Assets panel is not lost while plugin:list is pending (first paint hides it)', async () => {
    localStorage.clear();
    localStorage.setItem('sas-accordion-state', JSON.stringify({ scenes: false, '@signalsandsorcery/mix-assets': true }));
    let answer: (v: PluginInfoFixture[]) => void = () => undefined;
    const listMock = setupElectronAPI([]);
    listMock.mockImplementation(() => new Promise<PluginInfoFixture[]>((resolve) => { answer = resolve; }));

    render(<LoopWorkstation />);
    await waitFor(() => expect(listMock).toHaveBeenCalled());
    // first paint: mix-assets ships off, so its panel is not mounted (no pluginHost:* call can reach a host-less
    // registration) and the remembered selection is kept as it was
    expect(renderedPanelTestIds()).not.toContain('accordion-section-mix-assets');
    const pluginHost = (window as unknown as { electronAPI: { pluginHost: { invoke: jest.Mock; subscribe: jest.Mock } } }).electronAPI.pluginHost;
    expect(pluginHost.invoke.mock.calls.filter((c) => c[0] === '@signalsandsorcery/mix-assets')).toEqual([]);
    expect(pluginHost.subscribe.mock.calls.filter((c) => c[0] === '@signalsandsorcery/mix-assets')).toEqual([]);
    expect(JSON.parse(localStorage.getItem('sas-accordion-state') ?? '{}')['@signalsandsorcery/mix-assets']).toBe(true);

    // the registry answers: the user had it enabled, so it mounts and opens where they left it
    answer([makeBuiltinFixture('@signalsandsorcery/mix-assets', true, 0)]);
    await waitFor(() => expect(renderedPanelTestIds()).toContain('accordion-section-mix-assets'));
    expect(document.querySelector('[data-testid="accordion-header-@signalsandsorcery/mix-assets"]')?.getAttribute('aria-expanded')).toBe('true');
  });
  it('ignores a persisted panel order slot for the removed Synth V built-in', async () => {
    const list = setupElectronAPI([
      makeBuiltinFixture('@signalsandsorcery/synthv-generator', true, 0),
      makeBuiltinFixture('@signalsandsorcery/chat-panel', true, 1),
    ]);
    render(<LoopWorkstation />);
    await waitFor(() => expect(list).toHaveBeenCalled());
    await waitFor(() => expect(renderedPanelTestIds()[0]).toBe('accordion-section-chat'));
    expect(renderedPanelTestIds()).not.toContain('accordion-section-synthv');
  });

});
