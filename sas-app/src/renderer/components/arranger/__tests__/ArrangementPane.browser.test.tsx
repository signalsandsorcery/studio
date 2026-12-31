/**
 * Web / Mobile Lab limits the full timeline Arranger to Desktop and shows a dedicated
 * Transitions & Minstrel workspace with direct Publish & Export .sasplay actions.
 */
import React from 'react';
import { render, screen } from '@testing-library/react';
import { ArrangementPane } from '../ArrangementPane';

let mockNarrow = false;
jest.mock('../../../utils/fingerPage', () => ({
  useNarrowPage: (): boolean => mockNarrow,
  useFingerPage: (): boolean => mockNarrow,
}));
jest.mock('../../../services/browserModeAuth', () => ({
  isBrowserShimActive: (): boolean => true,
}));
jest.mock('../../../contexts/DeckContext', () => ({
  useDeck: () => ({ deckId: 'left' }),
}));
jest.mock('../TransitionsTab', () => ({
  TransitionsTab: (props: { canExport?: boolean; onPublish?: () => void; onExport?: () => void }) => (
    <div data-testid="transitions-tab">
      Transitions Ready
      <span data-testid="nested-can-export">{String(Boolean(props.canExport))}</span>
      {props.onPublish && <span data-testid="nested-publish">yes</span>}
      {props.onExport && <span data-testid="nested-export">yes</span>}
    </div>
  ),
}));
jest.mock('../useArrangementEditor', () => ({
  useArrangementEditor: () => ({
    view: {
      projectId: 'p1',
      catalog: { scenes: [], tracks: [] },
      doc: {
        schema: 'sas.arrangement.v1',
        id: 'auto-p1',
        projectId: 'p1',
        name: 'Song',
        instances: { i1: { id: 'i1', variantId: 'v1', order: 0 } },
        variants: { v1: { id: 'v1', sceneId: 's1', lengthBars: 4, layers: {} } },
      },
      arrangements: [{ id: 'auto-p1', name: 'Song', instanceCount: 1, updatedAt: '' }],
      selectedId: 'auto-p1',
      undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null },
      newLayers: [],
      buildProgress: null,
      stems: {},
      stemCounts: { total: 0, stale: 0, rendering: 0, busy: false, upToDate: false },
      arrangeMode: false,
      built: true,
      playing: false,
      owner: null,
      positionSeconds: 0,
      latencySeconds: 0,
      bpm: 120,
      loopInstanceId: null,
      rowMuteLive: true,
    },
    unavailable: false,
    saving: false,
    error: null,
    notice: null,
    noticeUndoLabel: null,
    busy: null,
    playPending: false,
    playhead: { subscribe: () => () => undefined, get: () => ({ playing: false, beat: 0 }) },
    levelsStore: { subscribe: () => () => undefined, get: () => ({}) },
    justEnded: () => false,
    reload: jest.fn(),
    retry: jest.fn(),
    clearError: jest.fn(),
    clearNotice: jest.fn(),
  }),
}));

describe('ArrangementPane in Web/Mobile browser mode', () => {
  beforeEach(() => {
    mockNarrow = false;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      arrangement: {
        transitions: {
          list: jest.fn(),
          make: jest.fn(),
          choose: jest.fn(),
          sound: jest.fn(),
          stop: jest.fn(),
          onChanged: () => () => undefined,
          onProgress: () => () => undefined,
        },
        publishing: {
          context: jest.fn(),
          state: jest.fn(),
          publish: jest.fn(),
          takeDown: jest.fn(),
        },
        on: () => () => undefined,
      },
    };
  });

  it('keeps Publish to Minstrel & Export .sasplay in the header on desktop Web Lab', () => {
    mockNarrow = false;
    render(<ArrangementPane boundProjectId="p1" />);
    expect(screen.queryByTestId('arrangement-tab-arrangement')).toBeNull();
    expect(screen.queryByTestId('arrangement-tab-cloud')).toBeNull();
    expect(screen.queryByTestId('arrangement-tab-lyrics')).toBeNull();
    expect(screen.getByTestId('transitions-tab')).toBeTruthy();
    expect(screen.getByTestId('arrangement-publish').textContent).toContain('Publish to Minstrel');
    expect(screen.getByTestId('arrangement-export').textContent).toContain('Export .sasplay');
    expect(screen.queryByTestId('nested-publish')).toBeNull();
    expect(screen.queryByTestId('nested-export')).toBeNull();
  });

  it('nests Publish & Export inside TransitionsTab on mobile layout (< 640px)', () => {
    mockNarrow = true;
    const onShowComposer = jest.fn();
    render(<ArrangementPane boundProjectId="p1" onShowComposer={onShowComposer} />);
    expect(screen.getByTestId('transitions-tab')).toBeTruthy();
    expect(screen.getByTestId('transitions-back-compose').textContent).toContain('Compose');
    expect(screen.getByTestId('arrangement-header').textContent).not.toContain('Publish to Minstrel');
    expect(screen.getByTestId('arrangement-header').textContent).not.toContain('Export .sasplay');
    expect(screen.getByTestId('nested-can-export').textContent).toBe('true');
    expect(screen.getByTestId('nested-publish').textContent).toBe('yes');
    expect(screen.getByTestId('nested-export').textContent).toBe('yes');
  });
});
