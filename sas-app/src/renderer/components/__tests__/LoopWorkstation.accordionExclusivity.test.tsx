/**
 * Tests that LoopWorkstation's accordion is genuinely one-at-a-time: opening
 * ANY panel collapses whichever panel was open before it.
 *
 * Regression guard. The mutually-exclusive group passed to useAccordionState
 * used to be a hand-typed list of panel ids that every new plugin had to
 * remember to extend. The Timbre Graph panel (since unshipped) went out
 * without being added to it, so clicking it left the previously-open panel
 * expanded underneath — two panels open at once. External plugins were never
 * in the list at all.
 *
 * useAccordionState treats a section that belongs to no group as independent
 * ("not in any group, just toggle"), so a missing id fails silently and looks
 * like a layout bug rather than a stale constant. These tests assert the
 * invariant over EVERY rendered panel instead of spot-checking ids, so the
 * next plugin that forgets to join the group fails here.
 */

import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { LoopWorkstation } from '../LoopWorkstation';
import { useConnection } from '../../contexts/ConnectionContext';
import { generateChordProgression } from '../../../music-engine/services/chord-progression-generator';

// The app mounts BindingProvider above the workstation. Keep this isolated
// component fixture independent of the main process binding poll.
jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => ({ boundProject: null }),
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

/** Every built-in panel, in default order. Mirrors src/plugins/index.ts. */
const BUILTIN_IDS = [
  '@signalsandsorcery/drum-generator',
  '@signalsandsorcery/instrument-generator',
  '@signalsandsorcery/synth-generator',
  '@signalsandsorcery/bass-generator',
  '@signalsandsorcery/ensemble-generator',
  '@signalsandsorcery/arp-generator',
  '@signalsandsorcery/pad-generator',
  '@signalsandsorcery/animate',
  '@signalsandsorcery/mix-assets',
  '@signalsandsorcery/loops',
  '@signalsandsorcery/stems',
  '@signalsandsorcery/recorder',
  '@signalsandsorcery/chat-panel',
];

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
  rendererUrl: string | null;
  sourceUrl: null;
  installMethod: string;
}

function makeFixture(
  id: string,
  sortOrder: number,
  overrides: Partial<PluginInfoFixture> = {}
): PluginInfoFixture {
  return {
    id,
    displayName: id,
    version: '1.0.0',
    description: '',
    generatorType: 'midi',
    status: 'active',
    enabled: true,
    sortOrder,
    builtIn: true,
    capabilities: {},
    rendererUrl: null,
    sourceUrl: null,
    installMethod: 'builtin',
    ...overrides,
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

/** Ids of every accordion header currently reporting aria-expanded="true". */
function openSectionIds(): string[] {
  return Array.from(document.querySelectorAll('[data-testid^="accordion-header-"]'))
    .filter((el) => el.getAttribute('aria-expanded') === 'true')
    .map((el) => (el.getAttribute('data-testid') as string).replace('accordion-header-', ''));
}

/** Ids of every accordion header currently rendered, in document order. */
function renderedSectionIds(): string[] {
  return Array.from(document.querySelectorAll('[data-testid^="accordion-header-"]')).map((el) =>
    (el.getAttribute('data-testid') as string).replace('accordion-header-', '')
  );
}

function clickHeader(id: string): void {
  fireEvent.click(screen.getByTestId(`accordion-header-${id}`));
}

describe('LoopWorkstation accordion mutual exclusivity', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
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

  it('collapses the previously-open panel when the last built-in is opened', async () => {
    // The shape of the original bug: open a panel, click the panel that was
    // missing from the group, and the first panel stayed open alongside it.
    const listMock = setupElectronAPI(BUILTIN_IDS.map((id, i) => makeFixture(id, i)));

    render(<LoopWorkstation />);
    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByTestId('accordion-header-@signalsandsorcery/recorder')).not.toBeNull()
    );

    clickHeader('@signalsandsorcery/synth-generator');
    expect(openSectionIds()).toEqual(['@signalsandsorcery/synth-generator']);

    clickHeader('@signalsandsorcery/recorder');
    expect(openSectionIds()).toEqual(['@signalsandsorcery/recorder']);
  });

  it('keeps exactly one section open no matter which panel is clicked', async () => {
    // Drift guard: asserted over every rendered section rather than a fixed
    // id list, so a panel added without joining the group fails here.
    const listMock = setupElectronAPI(BUILTIN_IDS.map((id, i) => makeFixture(id, i)));

    render(<LoopWorkstation />);
    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() => expect(renderedSectionIds()).toHaveLength(BUILTIN_IDS.length + 2));

    // 'scenes' and 'chords' are platform sections and share the same group.
    const sectionIds = renderedSectionIds();
    expect(sectionIds).toEqual(['scenes', 'chords', ...BUILTIN_IDS]);

    // 'scenes' ships expanded, and clicking the only-open section in a group
    // deliberately advances to the next one rather than closing it (see
    // useAccordionState). Park the open section somewhere else first so every
    // click below is a genuine "switch to a different panel".
    clickHeader('@signalsandsorcery/chat-panel');
    expect(openSectionIds()).toEqual(['@signalsandsorcery/chat-panel']);

    for (const id of sectionIds) {
      if (openSectionIds()[0] === id) continue;
      clickHeader(id);
      expect(openSectionIds()).toEqual([id]);
    }
  });

  it('collapses an open external plugin panel when a built-in is opened', async () => {
    const listMock = setupElectronAPI([
      ...BUILTIN_IDS.map((id, i) => makeFixture(id, i)),
      makeFixture('acme.external-panel', 99, {
        builtIn: false,
        rendererUrl: 'http://localhost:9999/index.html',
      }),
    ]);

    render(<LoopWorkstation />);
    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByTestId('accordion-header-acme.external-panel')).not.toBeNull()
    );

    clickHeader('acme.external-panel');
    expect(openSectionIds()).toEqual(['acme.external-panel']);

    clickHeader('@signalsandsorcery/recorder');
    expect(openSectionIds()).toEqual(['@signalsandsorcery/recorder']);
  });

  it('collapses an open built-in panel when an external plugin is opened', async () => {
    const listMock = setupElectronAPI([
      ...BUILTIN_IDS.map((id, i) => makeFixture(id, i)),
      makeFixture('acme.external-panel', 99, {
        builtIn: false,
        rendererUrl: 'http://localhost:9999/index.html',
      }),
    ]);

    render(<LoopWorkstation />);
    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByTestId('accordion-header-acme.external-panel')).not.toBeNull()
    );

    clickHeader('@signalsandsorcery/chat-panel');
    expect(openSectionIds()).toEqual(['@signalsandsorcery/chat-panel']);

    clickHeader('acme.external-panel');
    expect(openSectionIds()).toEqual(['acme.external-panel']);
  });
});
