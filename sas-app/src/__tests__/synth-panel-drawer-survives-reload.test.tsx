/**
 * Drawer view state survives an agent-mutation reload.
 *
 * Bug: with the sound drawer open on the Edit tab (piano roll showing), ANY
 * agent mutation — e.g. the chat agent running scene_set_loop_range to loop
 * bar 1 of a 16-bar scene — fired host.onAfterAgentMutation → loadTracks(),
 * which rebuilt every row via newTrackState (drawerOpen:false) and only
 * carried the edit buffer forward. The piano roll "disappeared" (drawer slammed
 * shut) although the notes were safe. carryTrackViewState (SDK panel-core)
 * now carries drawerOpen/drawerTab/editorStage too.
 *
 * Renders the REAL SynthGeneratorPanel source against the scriptable mock host
 * (same harness as synth-panel-behavior.test.tsx).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import React from 'react';
import { render, screen, waitFor, act } from '@testing-library/react';
import { createMockPluginHost, type MockPluginHost, type MockTrackHandle } from './helpers/mock-plugin-host';

jest.mock('@signalsandsorcery/plugin-sdk', () =>
  jest.requireActual('../../../sas-plugin-sdk/src/index'),
);
jest.mock('../../../sas-plugin-sdk/src/components/TrackRow', () => ({
  TrackRow: jest.requireActual('./helpers/sdk-component-stubs').StubTrackRow,
}));
jest.mock('../../../sas-plugin-sdk/src/components/CrossfadeTrackRow', () => ({
  CrossfadeTrackRow: jest.requireActual('./helpers/sdk-component-stubs').StubCrossfadeTrackRow,
}));
jest.mock('../../../sas-plugin-sdk/src/components/FadeTrackRow', () => ({
  FadeTrackRow: jest.requireActual('./helpers/sdk-component-stubs').StubFadeTrackRow,
}));
jest.mock('../../../sas-plugin-sdk/src/components/TransitionDesigner', () => ({
  TransitionDesigner: jest.requireActual('./helpers/sdk-component-stubs').StubTransitionDesigner,
}));
jest.mock('../../../sas-plugin-sdk/src/components/ImportTrackModal', () => ({
  ImportTrackModal: jest.requireActual('./helpers/sdk-component-stubs').StubImportTrackModal,
}));
jest.mock('../../../sas-plugin-sdk/src/components/SorceryProgressBar', () => ({
  SorceryProgressBar: jest.requireActual('./helpers/sdk-component-stubs').StubSorceryProgressBar,
  calculateTimeBasedTarget: () => 0,
}));

import SynthGeneratorPanel from '../../../sas-synth-plugin/SynthGeneratorPanel';
import { trackRowRenders, resetSdkStubRecorders } from './helpers/sdk-component-stubs';

const H1: MockTrackHandle = { id: 'eng-1', dbId: 'db-1', name: 'synth-alpha' };

// A 16-bar phrase: first note at bar 1, last note at bar 16 (beat 60).
const NOTES = [
  { pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
  { pitch: 64, startBeat: 60, durationBeats: 2, velocity: 90 },
];

function renderPanel(mock: MockPluginHost) {
  const props = {
    host: mock.host,
    activeSceneId: 'scene-1',
    isAuthenticated: true,
    isConnected: true,
    sceneContext: { hasContract: true, sceneType: 'scene' },
    isExpanded: true,
  };
  return render(<SynthGeneratorPanel {...(props as any)} />);
}

function lastRender(trackId: string): Record<string, any> {
  for (let i = trackRowRenders.length - 1; i >= 0; i--) {
    if (trackRowRenders[i].track.id === trackId) return trackRowRenders[i];
  }
  throw new Error(`no TrackRow render for ${trackId}`);
}

beforeEach(() => {
  resetSdkStubRecorders();
  jest.useRealTimers();
});

describe('drawer + piano roll survive an agent-mutation reload', () => {
  it('keeps the Edit tab open with its notes after onAfterAgentMutation → loadTracks', async () => {
    const mock = createMockPluginHost({ handles: [H1] });
    mock.host.readMidiNotes.mockResolvedValue({
      clips: [{ startTime: 0, endTime: 32, notes: NOTES }],
    });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());
    expect(lastRender('eng-1').drawerOpen).toBe(false);

    // User opens the drawer on the Edit tab → lazy MIDI load → piano roll shows 2 notes.
    act(() => { lastRender('eng-1').onTabChange('edit'); });
    await waitFor(() => {
      const r = lastRender('eng-1');
      expect(r.drawerOpen).toBe(true);
      expect(r.drawerTab).toBe('edit');
      expect(r.editNotes).toHaveLength(2);
    });
    expect(mock.host.readMidiNotes).toHaveBeenCalledTimes(1);

    // Chat agent runs e.g. scene_set_loop_range (loop bar 1 of 16) → the app
    // broadcasts mutations:tool-executed → onAfterAgentMutation → debounced reload.
    jest.useFakeTimers();
    mock.host.adoptSceneTracks.mockClear();
    act(() => { mock.fire.agentMutation(); });
    act(() => { jest.advanceTimersByTime(600); });
    jest.useRealTimers();
    await waitFor(() => expect(mock.host.adoptSceneTracks).toHaveBeenCalledTimes(1));
    await act(async () => {});

    // The reload is a data refresh, not a UI reset: drawer still open on Edit with its notes, which are read
    // again because the change may have been to them.
    const after = lastRender('eng-1');
    expect(after.drawerOpen).toBe(true);
    expect(after.drawerTab).toBe('edit');
    expect(after.editNotes).toHaveLength(2);
    expect(after.editNotes[1].startBeat).toBe(60);
    expect(mock.host.readMidiNotes).toHaveBeenCalledTimes(2);
  });

  it('leaves a track that was closed before the reload closed', async () => {
    const mock = createMockPluginHost({ handles: [H1] });
    renderPanel(mock);
    await waitFor(() => expect(screen.getByTestId('stub-trackrow-eng-1')).toBeTruthy());

    jest.useFakeTimers();
    act(() => { mock.fire.agentMutation(); });
    act(() => { jest.advanceTimersByTime(600); });
    jest.useRealTimers();
    await act(async () => {});

    const after = lastRender('eng-1');
    expect(after.drawerOpen).toBe(false);
    expect(after.drawerTab).toBe('fx');
  });
});
