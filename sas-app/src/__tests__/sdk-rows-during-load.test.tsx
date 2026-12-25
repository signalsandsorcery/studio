/** A panel's load reads for a moment. What the musician adds or deletes meanwhile is newer than what it read. */
/* eslint-disable @typescript-eslint/no-explicit-any */

import React from 'react';
import { render, waitFor, fireEvent, act } from '@testing-library/react';
import {
  createMockPluginHost,
  type MockTrackHandle,
} from './helpers/mock-plugin-host';

jest.mock('@signalsandsorcery/plugin-sdk', () =>
  jest.requireActual('../../../sas-plugin-sdk/src/index'),
);
jest.mock('../../../sas-plugin-sdk/src/components/TrackRow', () => ({
  TrackRow: jest.requireActual('./helpers/sdk-component-stubs').StubTrackRow,
}));
jest.mock('../../../sas-plugin-sdk/src/components/TransitionDesigner', () => ({
  TransitionDesigner: jest.requireActual('./helpers/sdk-component-stubs').StubTransitionDesigner,
}));
jest.mock('../../../sas-plugin-sdk/src/components/SorceryProgressBar', () => ({
  SorceryProgressBar: jest.requireActual('./helpers/sdk-component-stubs').StubSorceryProgressBar,
  calculateTimeBasedTarget: () => 0,
}));

import {
  GeneratorPanelShell,
  useGeneratorPanelCore,
  type GeneratorPanelAdapter,
} from '@signalsandsorcery/plugin-sdk';
import { resetSdkStubRecorders, trackRowRenders } from './helpers/sdk-component-stubs';

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const H1: MockTrackHandle = { id: 'eng-1', dbId: 'db-1', name: 'voice-1' };
const H2: MockTrackHandle = { id: 'eng-2', dbId: 'db-2', name: 'voice-2' };

function makeAdapter(): GeneratorPanelAdapter {
  return {
    identity: {
      familyKey: 'rowtest',
      familyLabel: 'RowTest',
      trackNamePrefix: 'rowtest',
      logTag: 'RowTestPanel',
      accentColor: '#FFFFFF',
      transitionAccentColor: '#FFFFFF',
      placeholderAccentColor: '#FFFFFF',
      maxTracks: 8,
      estimatedGenerationMs: 1000,
    },
    features: {
      instrumentPicker: false,
      bulkComposePlaceholders: false,
      exportMidi: false,
      transitionDesigner: false,
      importTracks: false,
    },
    createTrackOptions: () => ({}),
    buildSystemPrompt: () => 'sys',
    parseNotesResponse: () => [],
    sound: {
      applySound: jest.fn(async () => {}),
      captureSoundDescriptor: jest.fn(async () => null),
      copySnapshot: jest.fn(async () => 'label'),
      descriptorFromSnapshot: (snap: any) => snap,
      acceptedSnapshotKind: 'preset',
      historyMax: 12,
      importSoundLabel: 'Import Preset',
      importNoun: 'preset',
      previousSoundLabel: 'Previous preset',
    },
    shuffle: {
      shuffle: jest.fn(async () => ({ appliedName: 'X' })),
      isExhaustedError: () => false,
    },
    generation: { generate: async () => {} },
  } as unknown as GeneratorPanelAdapter;
}

function TestPanel({ ui, adapter }: { ui: any; adapter: GeneratorPanelAdapter }): React.ReactElement {
  const core = useGeneratorPanelCore({ ui, adapter });
  return <GeneratorPanelShell core={core} />;
}

/** What a panel is made of, and a way to hold the answer of the load that runs next. */
function panelParts(handles: MockTrackHandle[]) {
  const mock = createMockPluginHost({ handles, sceneData: {} });
  const read = mock.host.getAllSceneData as jest.Mock;
  const answer = read.getMockImplementation()!;
  let header: React.ReactNode = null;
  const ui = {
    host: mock.host, activeSceneId: 'scene-1', isAuthenticated: true, isConnected: true,
    sceneContext: { hasContract: true, sceneType: 'scene' }, isExpanded: true,
    onHeaderContent: (content: React.ReactNode) => { header = content; },
  };
  /** Holds the next load's answer. Call the result to let it end. */
  const holdNext = (): (() => Promise<void>) => {
    let release = (): void => {};
    read.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(answer()); }));
    return () => act(async () => { release(); });
  };
  return { mock, read, ui, adapter: makeAdapter(), holdNext, header: () => header };
}

/** The panel on the screen, with its parts. */
function renderPanel(handles: MockTrackHandle[]) {
  const { mock, read, ui, adapter, holdNext, header } = panelParts(handles);
  const view = render(<TestPanel ui={ui as any} adapter={adapter} />);
  /** Starts a load as the engine's return does. It has read the list of tracks, and waits. Call the result to let it end. */
  const loadHeld = async (): Promise<() => Promise<void>> => {
    const end = holdNext();
    const calls = read.mock.calls.length;
    act(() => { mock.fire.engineReady(); });
    await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(calls));
    return end;
  };
  const pressAdd = async (): Promise<void> => {
    const { getByTestId, unmount } = render(<>{header()}</>);
    await act(async () => { fireEvent.click(getByTestId('add-rowtest-track-button')); });
    unmount();
  };
  return { mock, view, ui, adapter, loadHeld, pressAdd };
}

beforeEach(() => {
  resetSdkStubRecorders();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('a panel that loads while a row is added or deleted', () => {
  it('keeps the row that was added', async () => {
    const { view, loadHeld, pressAdd } = renderPanel([]);
    await waitFor(() => expect(view.queryByText('Loading tracks...')).toBeNull());
    const end = await loadHeld();
    await pressAdd();
    expect(view.getByTestId('stub-trackrow-eng-new-1')).toBeTruthy();
    await end();
    expect(view.getByTestId('stub-trackrow-eng-new-1')).toBeTruthy();
  });

  it('does not bring back the row that was deleted', async () => {
    const { view, loadHeld } = renderPanel([H1, H2]);
    await waitFor(() => expect(view.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
    const end = await loadHeld();
    await act(async () => { fireEvent.click(view.getByTestId('stub-delete-eng-1')); });
    expect(view.queryByTestId('stub-trackrow-eng-1')).toBeNull();
    await end();
    expect(view.queryByTestId('stub-trackrow-eng-1')).toBeNull();
    expect(view.getByTestId('stub-trackrow-eng-2')).toBeTruthy();
  });

  it('does not bring it back either when the load began in the moment the rows were drawn', async () => {
    const { mock, ui, adapter, holdNext } = panelParts([H1, H2]);
    let end: (() => Promise<void>) | null = null;
    // A layout effect runs after the rows are in the page and before the panel's own later effects.
    function StartsALoad(): null {
      React.useLayoutEffect(() => {
        if (end || !document.querySelector('[data-testid="stub-trackrow-eng-1"]')) return;
        end = holdNext();
        mock.fire.engineReady();
      });
      return null;
    }
    function PanelAndLoad(): React.ReactElement {
      const core = useGeneratorPanelCore({ ui: ui as any, adapter });
      return <><GeneratorPanelShell core={core} /><StartsALoad /></>;
    }
    const view = render(<PanelAndLoad />);
    await waitFor(() => expect(end).not.toBeNull());
    await act(async () => { fireEvent.click(view.getByTestId('stub-delete-eng-1')); });
    expect(view.queryByTestId('stub-trackrow-eng-1')).toBeNull();
    await end!();
    expect(view.queryByTestId('stub-trackrow-eng-1')).toBeNull();
    expect(view.getByTestId('stub-trackrow-eng-2')).toBeTruthy();
  });

  it('shows a track once when a load has read it before its own row is there', async () => {
    const { mock, view, pressAdd } = renderPanel([]);
    await waitFor(() => expect(view.queryByText('Loading tracks...')).toBeNull());
    const create = mock.host.createTrack as jest.Mock;
    const real = create.getMockImplementation()!;
    create.mockImplementationOnce(async (options: unknown) => {
      const made = await real(options);
      mock.fire.engineReady();
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      return made;
    });
    await pressAdd();
    await waitFor(() => expect(view.getAllByTestId('stub-trackrow-eng-new-1')).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 40); }); });
    expect(view.getAllByTestId('stub-trackrow-eng-new-1')).toHaveLength(1);
  });
});

describe('a panel whose scene is gone for a moment', () => {
  const sceneIs = (view: ReturnType<typeof render>, ui: any, adapter: GeneratorPanelAdapter, scene: string | null): Promise<void> =>
    act(async () => { view.rerender(<TestPanel ui={{ ...ui, activeSceneId: scene }} adapter={adapter} />); });
  const drawerOpen = (id: string): boolean => trackRowRenders.filter((row) => row.track.id === id).at(-1)!.drawerOpen;

  it('opens the same scene again as it was: the drawer, its tab and the notes in the editor', async () => {
    const { view, ui, adapter } = renderPanel([H1, H2]);
    await waitFor(() => expect(view.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
    const row = () => trackRowRenders.filter((one) => one.track.id === 'eng-1').at(-1)!;
    await act(async () => { row().onToggleFxDrawer(); });
    await act(async () => { row().onTabChange('edit'); });
    const notes = [{ pitch: 60, velocity: 90, startBeat: 0, durationBeats: 1 }];
    await act(async () => { row().onNotesChange(notes); });
    await sceneIs(view, ui, adapter, null);
    expect(view.queryByTestId('stub-trackrow-eng-1')).toBeNull();
    await sceneIs(view, ui, adapter, 'scene-1');
    await waitFor(() => expect(view.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
    expect(row()).toMatchObject({ drawerOpen: true, drawerTab: 'edit', editNotes: notes });
    expect(drawerOpen('eng-2')).toBe(false);
  });

  it('opens another scene with its drawers closed, and the first one too when it comes back after that', async () => {
    const { view, ui, adapter } = renderPanel([H1]);
    await waitFor(() => expect(view.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
    await act(async () => { trackRowRenders.at(-1)!.onToggleFxDrawer(); });
    expect(drawerOpen('eng-1')).toBe(true);
    for (const scene of [null, 'scene-2', 'scene-1']) {
      await sceneIs(view, ui, adapter, scene);
      if (!scene) continue;
      await waitFor(() => expect(view.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
      expect(drawerOpen('eng-1')).toBe(false);
    }
  });
});

describe('the cursor after Add Track', () => {
  afterEach(() => { document.getElementById('page')?.remove(); });

  it.each([
    ['goes into the new track\'s prompt', '', '', 'prompt'],
    ['stays on the button that was reached since', '', 'button', 'button'],
    ['stays in the field that is written in, also when the track came from elsewhere', 'field', '', 'field'],
  ])('%s', async (_what, before, since, holds) => {
    const { view, pressAdd } = renderPanel([]);
    await waitFor(() => expect(view.queryByText('Loading tracks...')).toBeNull());
    const page = document.createElement('div');
    page.id = 'page';
    page.innerHTML = '<div data-testid="rowtest-section"><input id="prompt" data-testid="sdk-prompt-input"></div><button id="button"></button><textarea id="field"></textarea>';
    document.body.append(page);
    if (before) document.getElementById(before)!.focus();
    await pressAdd();
    if (since) document.getElementById(since)!.focus();
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 400); }); });
    expect(document.activeElement?.id).toBe(holds);
  });
});
