/**
 * LoopWorkstation — panel rail structure
 *
 * The workstation column is deliberately TWO-level, and both levels are
 * load-bearing:
 *
 *   .accordion-container            (scrolls only where Scenes and the rail's least height do not fit)
 *   ├── accordion-section-scenes    (pinned; outside the solo-mode overlay)
 *   └── div.relative                (SoloModeOverlay anchor — `absolute inset-0`)
 *       └── accordion-panel-rail    (overflow-y-auto — THE scroller)
 *           └── Contract + every plugin section
 *
 * Why it's shaped this way, and what each assertion here protects:
 *
 *  - The rail must exist and scroll. Before it did, the 13 builtin panels +
 *    Contract overflowed a container with `overflow-hidden`, so the bottom
 *    headers were silently CLIPPED (unreachable) while the open panel got
 *    squeezed to whatever space was left.
 *  - Scenes must stay OUTSIDE the rail: it's pinned at the top of the column,
 *    and it sits outside the solo-mode overlay on purpose ("always
 *    interactive, even in solo mode").
 *  - The rail must be nested INSIDE the `relative` wrapper, not be it:
 *    SoloModeOverlay is `absolute inset-0`, so if the wrapper itself scrolled,
 *    the overlay would slide away with the content.
 *
 * Mock preamble mirrors LoopWorkstation.accordionExclusivity.test.tsx.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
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

function makeFixture(id: string, sortOrder: number): PluginInfoFixture {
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

describe('LoopWorkstation panel rail', () => {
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

  async function renderWorkstation(): Promise<void> {
    const listMock = setupElectronAPI(BUILTIN_IDS.map((id, i) => makeFixture(id, i)));
    render(<LoopWorkstation />);
    await waitFor(() => expect(listMock).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.queryByTestId('accordion-header-@signalsandsorcery/recorder')).not.toBeNull()
    );
  }

  it('renders a scrolling rail for the plugin sections', async () => {
    await renderWorkstation();

    const rail = screen.getByTestId('accordion-panel-rail');
    // The whole point: this box scrolls so the headers can't be clipped.
    expect(rail.className).toContain('overflow-y-auto');
    // ...and it must be able to shrink below its content for that to happen.
    expect(rail.className).toContain('min-h-0');
  });

  it('keeps the Scenes section OUTSIDE the rail', async () => {
    await renderWorkstation();

    const rail = screen.getByTestId('accordion-panel-rail');
    const scenes = screen.getByTestId('accordion-section-scenes');
    expect(rail.contains(scenes)).toBe(false);
  });

  it('puts Contract and every plugin section INSIDE the rail', async () => {
    await renderWorkstation();

    const rail = screen.getByTestId('accordion-panel-rail');
    expect(rail.contains(screen.getByTestId('accordion-section-chords'))).toBe(true);
    for (const id of BUILTIN_IDS) {
      const header = screen.getByTestId(`accordion-header-${id}`);
      expect(rail.contains(header)).toBe(true);
    }
  });

  it('nests the rail inside the solo-mode overlay anchor, not in place of it', async () => {
    // SoloModeOverlay is `absolute inset-0` against the `relative` wrapper. If
    // the rail WERE that wrapper, the overlay would scroll away with the
    // content instead of covering the panel area.
    await renderWorkstation();

    const rail = screen.getByTestId('accordion-panel-rail');
    const anchor = rail.parentElement;
    expect(anchor).not.toBeNull();
    expect(anchor?.className).toContain('relative');
    expect(anchor?.className).not.toContain('overflow-y-auto');
  });

  it('keeps a least height for the panels, and lets the column scroll where that does not fit', async () => {
    // Beside an open arranger the open Scenes took the whole column, and no panel could be reached.
    await renderWorkstation();

    expect(screen.getByTestId('accordion-panel-rail').parentElement?.className).toContain('min-h-[var(--sas-panel-rail-min-h)]');
    const css = readFileSync(join(__dirname, '../../styles/index.css'), 'utf8');
    expect(css).toMatch(/--sas-panel-rail-min-h: 200px;/);
    expect(/\.accordion-container \{([^}]*)\}/.exec(css)?.[1]).toContain('overflow-y-auto');
  });
});
