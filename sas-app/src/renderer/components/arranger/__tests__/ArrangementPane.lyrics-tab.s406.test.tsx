/**
 * @jest-environment jsdom
 *
 * S-406: the arrangement row's third tab. "Lyrics" sits beside Arrangement and Cloud; choosing it shows the song's
 * cards (read through tools:execute lyrics_get) in place of the timeline, and the timeline comes back with
 * "Arrangement". Harness: ArrangementPane.copy.test.tsx (a fake window.electronAPI.arrangement).
 */
import { asArrangementId, asSceneId, asTrackId, orderedInstances, seedDoc, type ArrangementDoc, type SceneCatalog } from '@signalsandsorcery/arranger-contract';
import { fireEvent, render, screen } from '@testing-library/react';
import React from 'react';

import type { ArrangementViewState } from '../../../../shared/types/arrangement-editor.types';

jest.mock('../../../contexts/DeckContext', () => ({
  useDeck: (): { setDeckScene: jest.Mock } => ({ setDeckScene: jest.fn() }),
}));

import { ArrangementPane } from '../ArrangementPane';

const catalog: SceneCatalog = {
  scenes: [
    { id: asSceneId('verse'), name: 'Verse', loopBars: 4, meter: '4/4' },
    { id: asSceneId('hook'), name: 'Hook', loopBars: 2, meter: '4/4' },
  ],
  tracks: [
    { id: asTrackId('kick'), homeSceneId: asSceneId('verse'), panelId: 'drum', name: 'Kick' },
    { id: asTrackId('lead'), homeSceneId: asSceneId('hook'), panelId: 'synth', name: 'Lead' },
  ],
};
let n = 0;
const doc = (): ArrangementDoc => seedDoc(catalog, null, { arrangementId: asArrangementId('arr-1'), projectId: 'p1', name: 'Song', newId: () => `s${++n}` });

function viewOf(d: ArrangementDoc): ArrangementViewState {
  return {
    projectId: 'p1',
    arrangements: [{ id: 'arr-1', name: 'Song', instanceCount: 2, updatedAt: '2026-10-25' }],
    selectedId: 'arr-1',
    doc: d,
    catalog,
    undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null },
    stems: {},
    stemCounts: { total: 0, stale: 0, rendering: 0, upToDate: true, busy: false },
    newLayers: [],
    buildProgress: null,
    arrangeMode: false,
    built: false,
    owner: null,
    playing: false,
    positionSeconds: 0,
    bpm: 120,
    loopInstanceId: null,
  };
}

beforeAll(() => {
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});

let toolCalls: string[];
beforeEach(() => {
  n = 0;
  toolCalls = [];
  const d = doc();
  const [verse, hook] = orderedInstances(d).map((i) => String(i.id));
  const ok = <T,>(data: T): Promise<{ ok: true; data: T }> => Promise.resolve({ ok: true, data });
  const lyricsView = {
    projectId: 'p1',
    arrangementId: 'arr-1',
    description: '',
    spare: [],
    updatedAt: null,
    songWriters: [],
    sections: [verse, hook].map((instanceId, index) => ({
      instanceId,
      sceneId: index === 0 ? 'verse' : 'hook',
      sceneName: index === 0 ? 'Verse' : 'Hook',
      label: index === 0 ? 'Verse' : 'Hook',
      index,
      occurrence: 1,
      startBar: 1,
      bars: 4,
      lines: [],
      locks: [],
      hints: [],
      role: null,
      sameAs: null,
      take: null,
      renderedSig: null,
      voiceTrackDbId: 'v',
      status: 'empty',
      inDocument: false,
    })),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    arrangement: {
      getView: jest.fn(() => ok(viewOf(d))),
      setLevelStreaming: jest.fn(() => ok(true)),
      on: jest.fn(() => (): void => undefined),
    },
    tools: {
      execute: jest.fn(async (tool: string) => {
        toolCalls.push(tool);
        return tool === 'lyrics_get' ? { success: true, message: '', changes: lyricsView } : { success: true, message: '', changes: {} };
      }),
    },
    events: { onDomainEvent: jest.fn(() => (): void => undefined) },
  };
});
afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('ArrangementPane: the Lyrics tab (S-406)', () => {
  it('a third tab; choosing it shows the song\'s cards from lyrics_get, and Arrangement brings the timeline back', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    expect(screen.getByTestId('arrangement-tab-arrangement')).toBeTruthy();
    expect(screen.getByTestId('arrangement-tab-cloud')).toBeTruthy();
    const lyrics = screen.getByTestId('arrangement-tab-lyrics');
    expect(lyrics.textContent).toBe('Lyrics');
    await screen.findByTestId('arrangement-mode'); // the view is loaded
    fireEvent.click(lyrics);
    expect(await screen.findByTestId('lyrics-tab')).toBeTruthy();
    expect(screen.getAllByTestId(/^lyrics-card-/)).toHaveLength(2);
    expect(toolCalls).toContain('lyrics_get');
    fireEvent.click(screen.getByTestId('arrangement-tab-arrangement'));
    expect(screen.queryByTestId('lyrics-tab')).toBeNull();
  });
});
