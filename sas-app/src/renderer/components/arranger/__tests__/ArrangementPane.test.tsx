/**
 * ArrangementPane (S-061) over a fake `window.electronAPI.arrangement`: the
 * empty states, the header (arrangement switcher, compose ⇄ arrange, play,
 * the stems indicator, build progress, labelled undo / redo, rename), the
 * editor's own Cmd-Z (global shortcuts stand down inside it), push events
 * (doc-changed, stems-status, arrangement levels → the position readout),
 * the Cloud tab, and a palette gesture reaching applyOps with its label.
 */
import {
  applyOps,
  asArrangementId,
  asSceneId,
  copyRegion,
  pasteRegionOps,
  orderedInstances,
  asTrackId,
  seedDoc,
  type ArrangementDoc,
  type SceneCatalog,
} from '@signalsandsorcery/arranger-contract';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import type { ArrangementViewState } from '../../../../shared/types/arrangement-editor.types';

const selectScene = jest.fn(async () => undefined);
const stopAllDecks = jest.fn(async () => undefined);
jest.mock('../../../contexts/DeckContext', () => ({
  useDeck: (): object => ({ stopAllDecks: () => stopAllDecks() }),
}));

import { commandTargets } from '../../../commands/registry';
import { ArrangementPane, revealTargetOf } from '../ArrangementPane';
import { PLAYHEAD_ANCHOR_QUIET_MS } from '../playhead-store';
import { resetSessionToolForTests } from '../useArrangementClipboard';
import { EditCommandRouter } from '../../../services/edit-command-router';
import { useKeyboardShortcuts } from '../../../hooks/useKeyboardShortcuts';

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
function doc(name = 'Song'): ArrangementDoc {
  return seedDoc(catalog, null, { arrangementId: asArrangementId('arr-1'), projectId: 'p1', name, newId: () => `s${++n}` });
}

function viewOf(overrides: Partial<ArrangementViewState> = {}): ArrangementViewState {
  return {
    projectId: 'p1',
    arrangements: [{ id: 'arr-1', name: 'Song', instanceCount: 2, updatedAt: '2026-09-29' }],
    selectedId: 'arr-1',
    doc: doc(),
    catalog,
    undo: { canUndo: false, canRedo: false, undoLabel: null, redoLabel: null },
    stems: { kick: 'fresh', lead: 'stale' },
    stemCounts: { total: 2, stale: 1, rendering: 0, upToDate: false, busy: false },
    newLayers: [],
    buildProgress: null,
    arrangeMode: false,
    built: false,
    owner: null,
    playing: false,
    positionSeconds: 0,
    bpm: 120,
    loopInstanceId: null,
    ...overrides,
  };
}

type Listener = (payload: unknown) => void;
let listeners: Map<string, Set<Listener>>;
let api: Record<string, jest.Mock>;
let currentView: ArrangementViewState;

const ok = <T,>(data: T): Promise<{ ok: true; data: T }> => Promise.resolve({ ok: true, data });
const emit = (channel: string, payload: unknown): void => {
  for (const l of listeners.get(channel) ?? []) l(payload);
};

beforeAll(() => {
  // jsdom: no PointerEvent (shim on MouseEvent), no canvas 2D context, no ResizeObserver.
  if (typeof window.PointerEvent === 'undefined') {
    class PointerEventShim extends MouseEvent {
      readonly pointerId: number;
      readonly pointerType: string;
      readonly isPrimary: boolean;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
        this.pointerType = init.pointerType ?? 'mouse';
        this.isPrimary = init.isPrimary ?? true;
      }
    }
    (window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventShim;
    (globalThis as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventShim;
  }
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});

beforeEach(() => {
  n = 0;
  selectScene.mockClear();
  commandTargets().set('compose', { selectScene } as never);
  stopAllDecks.mockClear();
  listeners = new Map();
  currentView = viewOf();
  const editResult = { ok: true, doc: currentView.doc, dropped: [], undo: { canUndo: true, canRedo: false, undoLabel: 'Insert Hook', redoLabel: null } };
  api = {
    getView: jest.fn(() => ok(currentView)),
    applyOps: jest.fn(() => ok(editResult)),
    undo: jest.fn(() => ok({ ...editResult, undo: { canUndo: false, canRedo: true, undoLabel: null, redoLabel: 'Insert Hook' } })),
    redo: jest.fn(() => ok(editResult)),
    create: jest.fn(() => ok(currentView)),
    rename: jest.fn(() => ok(editResult)),
    remove: jest.fn(() => ok(currentView)),
    select: jest.fn(() => ok(currentView)),
    enterMode: jest.fn(() => ok({ ...currentView, arrangeMode: true, built: true })),
    leaveMode: jest.fn(() => ok({ ...currentView, arrangeMode: false })),
    play: jest.fn(() => ok(true)),
    stop: jest.fn(() => ok(true)),
    seek: jest.fn(() => ok(true)),
    setLoop: jest.fn(() => ok(true)),
    setLevelStreaming: jest.fn(() => ok(true)),
    acknowledgeNewLayer: jest.fn(() => ok(true)),
    renderStale: jest.fn(() => ok({ started: true, stale: 1 })),
    on: jest.fn((channel: string, cb: Listener) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)?.add(cb);
      return (): void => {
        listeners.get(channel)?.delete(cb);
      };
    }),
  };
  (window as unknown as { electronAPI: unknown }).electronAPI = { arrangement: api };
});

afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('empty states', () => {
  it('no project → a hint, no calls', () => {
    render(<ArrangementPane boundProjectId={null} />);
    expect(screen.getByTestId('arrangement-empty').textContent).toContain('Open a project');
    expect(api.getView).not.toHaveBeenCalled();
  });

  it('no arrangement yet → "Start arrangement" enters arrange mode (which seeds)', async () => {
    currentView = viewOf({ doc: null, selectedId: null, arrangements: [] });
    render(<ArrangementPane boundProjectId="p1" />);
    fireEvent.click(await screen.findByTestId('arrangement-start'));
    await waitFor(() => expect(api.enterMode).toHaveBeenCalledTimes(1));
  });
});

describe('header', () => {
  it('one arrangement per project (S-105): no switcher / New / Rename / Delete; the stems indicator ("Render stale (N)" → renderStale) and the editor', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    for (const gone of ['arrangement-select', 'arrangement-new', 'arrangement-rename', 'arrangement-delete']) {
      expect(screen.queryByTestId(gone)).toBeNull();
    }
    const stems = screen.getByTestId('arrangement-stems');
    expect(stems.textContent).toBe('Render stale (1)');
    fireEvent.click(stems);
    await waitFor(() => expect(api.renderStale).toHaveBeenCalled());
    expect(document.querySelector('[data-sas-part="arranger"]')).not.toBeNull();
  });

  it('Export… appears in arrange mode only and opens the export dialog for this arrangement (S-062)', async () => {
    api.exportContext = jest.fn(() => ok({ defaultFolder: '/Exports', runningJobId: null }));
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    expect(screen.queryByTestId('arrangement-export')).toBeNull();
    fireEvent.click(screen.getByTestId('arrangement-mode'));
    fireEvent.click(await screen.findByTestId('arrangement-export'));
    expect(screen.getByTestId('arrangement-export-overlay').textContent).toContain('Export “Song”');
    await waitFor(() => expect((screen.getByTestId('export-destination') as HTMLInputElement).value).toBe('/Exports'));
    expect(screen.getByTestId('export-stale').textContent).toMatch(/1 layer stem is out of date/);
    fireEvent.click(screen.getByTestId('arrangement-export-overlay'));
    expect(screen.queryByTestId('arrangement-export-overlay')).toBeNull();
  });

  it("the menu's export of the song opens the same dialog with the song ticked; without a song it says why", async () => {
    api.exportContext = jest.fn(() => ok({ defaultFolder: '/Exports', runningJobId: null }));
    let choose = (): void => undefined;
    const showToast = jest.fn();
    const onShowArranger = jest.fn();
    Object.assign(window, { showToast });
    Object.assign((window as unknown as { electronAPI: object }).electronAPI, { fileMenu: { onExportSong: (cb: () => void) => { choose = cb; return () => undefined; } } });
    const pane = render(<ArrangementPane boundProjectId={null} onShowArranger={onShowArranger} />);
    act(() => choose());
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Open a project first.' }));
    expect(onShowArranger).not.toHaveBeenCalled();

    pane.rerender(<ArrangementPane boundProjectId="p1" onShowArranger={onShowArranger} />);
    await screen.findByTestId('arrangement-mode');
    act(() => choose());
    expect(onShowArranger).toHaveBeenCalled();
    expect((await screen.findByTestId('export-song') as HTMLInputElement).checked).toBe(true);
    pane.unmount();

    currentView = viewOf({ doc: null, selectedId: null, arrangements: [] });
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-start');
    act(() => choose());
    expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringContaining('The arrangement is empty') }));
    expect(screen.queryByTestId('arrangement-export-overlay')).toBeNull();
    delete (window as { showToast?: unknown }).showToast;
  });

  it('compose ⇄ arrange reports the mode to the page; play / stop', async () => {
    const onModeChange = jest.fn();
    render(<ArrangementPane boundProjectId="p1" onModeChange={onModeChange} />);
    fireEvent.click(await screen.findByTestId('arrangement-mode'));
    await waitFor(() => expect(onModeChange).toHaveBeenLastCalledWith(true));
    expect(screen.getByTestId('arrangement-mode').textContent).toBe('Arranging');
    await waitFor(() => expect(api.setLevelStreaming).toHaveBeenCalledWith(true)); // meters on in arrange mode

    fireEvent.click(screen.getByTestId('arrangement-play'));
    await waitFor(() => expect(screen.getByTestId('arrangement-play').textContent).toBe('Stop'));
    fireEvent.click(screen.getByTestId('arrangement-play'));
    await waitFor(() => expect(api.stop).toHaveBeenCalled());
  });

  it('build progress; up-to-date indicator', async () => {
    currentView = viewOf({ buildProgress: { planId: 'p', done: 1, total: 3 }, stemCounts: { total: 2, stale: 0, rendering: 0, upToDate: true, busy: false } });
    render(<ArrangementPane boundProjectId="p1" />);
    // S-115: the build folds into the calm busy indicator (it replaces the stem state while busy).
    expect((await screen.findByTestId('arrangement-busy')).textContent).toContain('Building 1/3…');
    const built = async (arrangeMode: boolean): Promise<void> => {
      currentView = viewOf({ arrangeMode, buildProgress: null, stemCounts: { total: 2, stale: 0, rendering: 0, upToDate: true, busy: false } });
      await act(async () => {
        emit('arrangement:playback-event', { type: 'built', projectId: 'p1', arrangementId: 'arr-1', planId: 'p' });
      });
    };
    await built(true);
    expect((await screen.findByTestId('arrangement-stems')).textContent).toContain('arrangement up to date');
    await built(false); // while composing an edit can make a layer old and nobody looks
    expect(screen.queryByTestId('arrangement-stems')).toBeNull();
    expect(screen.queryByTestId('arrangement-busy')).toBeNull();
  });
});

describe('editing', () => {
  it('a palette gesture reaches applyOps as ONE labelled batch; Cmd-Z / Shift-Cmd-Z undo / redo the arrangement', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    const chip = document.querySelector('[data-sas-part="palette-scene"]') as HTMLElement;
    expect(chip).not.toBeNull();
    fireEvent.pointerDown(chip, { clientX: 0, clientY: 5, button: 0 });
    fireEvent.pointerUp(chip, { clientX: 0, clientY: 5, button: 0 });
    await waitFor(() => expect(api.applyOps).toHaveBeenCalledTimes(1));
    const [arrangementId, ops, label] = api.applyOps.mock.calls[0];
    expect(arrangementId).toBe('arr-1');
    expect((ops as Array<{ op: string }>).map((o) => o.op)).toContain('insert_instance');
    expect(label).toMatch(/Insert/);
    await waitFor(() => expect((screen.getByTestId('arrangement-undo') as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByTestId('arrangement-undo').getAttribute('title')).toBe('Undo Insert Hook');

    const pane = screen.getByTestId('arrangement-pane');
    expect(pane.getAttribute('data-own-shortcuts')).toBe('arrangement');
    fireEvent.keyDown(pane, { key: 'z', metaKey: true });
    await waitFor(() => expect(api.undo).toHaveBeenCalledWith('arr-1'));
    fireEvent.keyDown(pane, { key: 'z', metaKey: true, shiftKey: true });
    await waitFor(() => expect(api.redo).toHaveBeenCalledWith('arr-1'));
  });

  it('push events: a doc change (an agent edit) and a stems update re-render; levels move the position readout', async () => {
    currentView = viewOf({ arrangeMode: true });
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    act(() => {
      emit('arrangement:doc-changed', {
        projectId: 'p1', arrangementId: 'arr-1', source: 'edit', doc: doc('Renamed by agent'),
        undo: { canUndo: true, canRedo: false, undoLabel: 'Rename', redoLabel: null },
      });
    });
    expect(screen.getByTestId('arrangement-undo').getAttribute('title')).toBe('Undo Rename');
    act(() => {
      emit('arrangement:stems-status', {
        projectId: 'p1', layers: [{ trackId: 'kick', sceneId: 'verse', name: 'Kick', state: 'fresh' }, { trackId: 'lead', sceneId: 'hook', name: 'Lead', state: 'fresh' }],
        staleCount: 0, renderingCount: 0, upToDate: true, rendering: false,
      });
    });
    expect(screen.getByTestId('arrangement-stems').textContent).toContain('up to date');
    // S-217: the level stream only streams (and only counts) while the arrangement plays, and not in
    // the moment right after an anchor (the view load's) — events then may predate it.
    act(() => {
      emit('engine:arrangementStateChanged', { property: 'playing', value: true });
      emit('arrangement:playback-event', { type: 'advancing', startSeconds: 0, positionSeconds: 0, latencySeconds: 0 });
    });
    await new Promise((resolve) => setTimeout(resolve, PLAYHEAD_ANCHOR_QUIET_MS + 20));
    act(() => {
      emit('engine:arrangementLevels', { master: { leftDb: -12, rightDb: -12 }, tracks: {}, buses: {}, positionSeconds: 75.4 });
    });
    expect(screen.getByTestId('arrangement-position').textContent).toBe('1:15');
  });

  it('S-217: a level event while stopped never moves the readout (a late one must not undo a stop)', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    const before = screen.getByTestId('arrangement-position').textContent;
    await new Promise((resolve) => setTimeout(resolve, PLAYHEAD_ANCHOR_QUIET_MS + 20));
    act(() => {
      emit('engine:arrangementLevels', { master: { leftDb: -12, rightDb: -12 }, tracks: {}, buses: {}, positionSeconds: 75.4 });
    });
    expect(screen.getByTestId('arrangement-position').textContent).toBe(before);
  });

  it('opening an instance (double-click) leaves arrange mode, jumps the composition to its scene and names what it plays', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    const block = document.querySelector('[data-sas-part="instance"]') as HTMLElement;
    expect(block).not.toBeNull();
    fireEvent.doubleClick(block);
    await waitFor(() => expect(api.leaveMode).toHaveBeenCalled());
    await waitFor(() => expect(selectScene).toHaveBeenCalledWith('verse'));
    expect(screen.getByTestId('arrangement-opened').textContent).toContain('Plays: Kick');
  });

  it('the Cloud tab shows the cloud arranger panel', async () => {
    render(<ArrangementPane boundProjectId="p1" cloudPanel={<div data-testid="cloud-panel">cloud</div>} />);
    fireEvent.click(await screen.findByTestId('arrangement-tab-cloud'));
    expect(screen.getByTestId('cloud-panel')).toBeTruthy();
    expect(screen.queryByTestId('arrangement-mode')).toBeNull();
  });
});

describe('S-082 polish', () => {
  it('⌘Z in the pane undoes the arrangement’s last edit (S-105: no delete / restore any more)', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    fireEvent.keyDown(screen.getByTestId('arrangement-pane'), { key: 'z', metaKey: true });
    await waitFor(() => expect(api.undo).toHaveBeenCalledWith('arr-1'));
    expect(api.undo).toHaveBeenCalledTimes(1);
  });

  it('while something plays, stale stems say "will refresh when stopped" instead of offering a button that does nothing', async () => {
    currentView = viewOf({ playing: true, owner: 'arrangement', arrangeMode: true });
    render(<ArrangementPane boundProjectId="p1" />);
    const stems = await screen.findByTestId('arrangement-stems');
    expect(stems.textContent).toBe('1 stale — will refresh when stopped');
    expect(stems.tagName).toBe('SPAN');
  });

  it('S-912 r2: a deck playing (owner composition, the arrangement stopped) still offers Render stale; it renders', async () => {
    currentView = viewOf({ playing: false, owner: 'composition', arrangeMode: true });
    render(<ArrangementPane boundProjectId="p1" />);
    const stems = await screen.findByTestId('arrangement-stems');
    expect(stems.tagName).toBe('BUTTON');
    expect(stems.textContent).toBe('Render stale (1)');
    fireEvent.click(stems);
    await waitFor(() => expect(api.renderStale).toHaveBeenCalledTimes(1));
  });

  it('a loop that ends after the arrangement is cleared, which says so and un-marks the instance', async () => {
    currentView = viewOf({ arrangeMode: true, loopInstanceId: 's1' });
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    act(() => {
      emit('arrangement:playback-event', { type: 'loop-cleared' });
    });
    expect(screen.getByTestId('arrangement-notice').textContent).toContain('Looping stopped: the arrangement now ends before the loop does.');
  });
});

describe('the arranger-ui instance context menu reaches the host (S-082 items 5–7)', () => {
  it('right-click → Loop calls setLoop; Edit this scene opens it in compose', async () => {
    currentView = viewOf({ arrangeMode: true, built: true });
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    const block = document.querySelector('[data-sas-part="instance"]') as HTMLElement;
    fireEvent.contextMenu(block, { clientX: 10, clientY: 10 });
    const menu = document.querySelector('[data-sas-part="instance-menu"]') as HTMLElement;
    expect(menu).not.toBeNull();
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((b) => b.textContent);
    expect(items).toEqual(expect.arrayContaining(['Rename', 'Delete']));

    const loop = Array.from(menu.querySelectorAll('[role="menuitem"]')).find((b) => /^Loop/.test(b.textContent ?? '')) as HTMLElement;
    fireEvent.click(loop);
    const first = String(orderedInstances(currentView.doc as ArrangementDoc)[0].id);
    await waitFor(() => expect(api.setLoop).toHaveBeenCalledWith(first));

    fireEvent.contextMenu(document.querySelector('[data-sas-part="instance"]') as HTMLElement, { clientX: 10, clientY: 10 });
    const edit = Array.from(document.querySelectorAll('[data-sas-part="instance-menu"] [role="menuitem"]')).find((b) => /Edit this scene/.test(b.textContent ?? '')) as HTMLElement;
    fireEvent.click(edit);
    await waitFor(() => expect(api.leaveMode).toHaveBeenCalled());
    await waitFor(() => expect(selectScene).toHaveBeenCalledWith('verse'));
  });
});

describe('folded rows (S-095): the pane asks the page to show the row the user now needs', () => {
  it('opening an instance (double-click or Edit this scene) asks for the composer', async () => {
    const onShowComposer = jest.fn();
    render(<ArrangementPane boundProjectId="p1" onShowComposer={onShowComposer} />);
    await screen.findByTestId('arrangement-mode');
    fireEvent.doubleClick(document.querySelector('[data-sas-part="instance"]') as HTMLElement);
    await waitFor(() => expect(onShowComposer).toHaveBeenCalledTimes(1));
  });

  it('arrangement playback starting (here, a shortcut or an agent) asks for the arranger; stopping does not', async () => {
    const onShowArranger = jest.fn();
    currentView = viewOf({ arrangeMode: true, built: true });
    render(<ArrangementPane boundProjectId="p1" onShowArranger={onShowArranger} />);
    await screen.findByTestId('arrangement-mode');
    expect(onShowArranger).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('arrangement-play'));
    await waitFor(() => expect(onShowArranger).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('arrangement-play'));
    await waitFor(() => expect(api.stop).toHaveBeenCalled());
    expect(onShowArranger).toHaveBeenCalledTimes(1);
  });
});

describe('clipboard, tool and notices (S-097, D-048)', () => {
  const editorRoot = (): HTMLElement => document.querySelector('[data-sas-part="arranger"]') as HTMLElement;
  const kickBars = (d: ArrangementDoc) => copyRegion(d, catalog, { spans: [{ trackId: asTrackId('kick'), fromBar: 1, toBar: 2 }] });

  beforeEach(() => {
    resetSessionToolForTests();
    api.clipboardGet = jest.fn(() => ok(null));
    api.clipboardSet = jest.fn(() => ok(true));
  });

  it('⌘A ⌘C in the editor puts the sections on the SESSION clipboard (main process) and the header names it', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    expect(screen.queryByTestId('arrangement-clipboard')).toBeNull();
    fireEvent.keyDown(editorRoot(), { key: 'a', metaKey: true });
    fireEvent.keyDown(editorRoot(), { key: 'c', metaKey: true });
    await waitFor(() => expect(api.clipboardSet).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sections', v: 1 })));
    const clip = api.clipboardSet.mock.calls[0][0] as { label: string };
    expect(screen.getByTestId('arrangement-clipboard').textContent).toContain(clip.label);
  });

  it("⌘V pastes the session's clipboard (copied in another arrangement, or by an agent) at the playhead as ONE labelled batch", async () => {
    currentView = viewOf({ positionSeconds: 8 }); // 120 BPM, 4/4 → bar 5: the Hook, where the kick is off
    const clip = kickBars(currentView.doc as ArrangementDoc);
    expect(clip).not.toBeNull();
    api.clipboardGet = jest.fn(() => ok(clip));
    render(<ArrangementPane boundProjectId="p1" />);
    await waitFor(() => expect(screen.getByTestId('arrangement-clipboard').textContent).toContain(clip!.label));
    fireEvent.keyDown(editorRoot(), { key: 'v', metaKey: true });
    await waitFor(() => expect(api.applyOps).toHaveBeenCalledTimes(1));
    const [arrangementId, ops, label] = api.applyOps.mock.calls[0];
    expect(arrangementId).toBe('arr-1');
    expect((ops as Array<{ op: string; trackId?: string }>).some((o) => o.op === 'set_layer_play' && o.trackId === 'kick')).toBe(true);
    expect(label).toMatch(/^Paste Kick/);
  });

  it("an agent's arrangement_copy updates the clipboard with a quiet notice that fades; another project's copy is ignored", async () => {
    jest.useFakeTimers();
    try {
      render(<ArrangementPane boundProjectId="p1" />);
      await act(async () => {
        await Promise.resolve();
      });
      const clip = kickBars(currentView.doc as ArrangementDoc);
      act(() => emit('arrangement:clipboard-changed', { projectId: 'p2', clipboard: clip, source: 'agent' }));
      expect(screen.queryByTestId('arrangement-clipboard')).toBeNull();
      act(() => emit('arrangement:clipboard-changed', { projectId: 'p1', clipboard: clip, source: 'agent' }));
      expect(screen.getByTestId('arrangement-clipboard').textContent).toContain(clip!.label);
      expect(screen.getByTestId('arrangement-clip-notice').textContent).toBe(`Copied by an agent: ${clip!.label}`);
      act(() => {
        jest.advanceTimersByTime(4100);
      });
      expect(screen.queryByTestId('arrangement-clip-notice')).toBeNull();
      expect(api.clipboardSet).not.toHaveBeenCalled(); // mirrored, never echoed back
    } finally {
      jest.useRealTimers();
    }
  });

  it("the editor's notices show as the pane's quiet status line", async () => {
    // Pasting the same bars AGAIN changes nothing, and the contract says so ("already plays exactly
    // that"). Contract 0.7.0's first paste over bars 1–2 also marks them a clip (set_layer_splits),
    // so the view's doc already carries that first paste.
    const fresh = doc();
    const clip = kickBars(fresh);
    if (!clip) throw new Error('nothing to copy');
    const first = pasteRegionOps(fresh, catalog, clip, 1, { newId: () => `x${++n}` });
    const pasted = applyOps(fresh, first.ops, { catalog }).doc as ArrangementDoc;
    currentView = viewOf({ positionSeconds: 0, doc: pasted });
    api.clipboardGet = jest.fn(() => ok(kickBars(pasted)));
    render(<ArrangementPane boundProjectId="p1" />);
    await waitFor(() => expect(screen.queryByTestId('arrangement-clipboard')).not.toBeNull());
    fireEvent.keyDown(editorRoot(), { key: 'v', metaKey: true });
    // The pane's status line carries the editor's own notice (whatever the contract's note says).
    await waitFor(() => expect(screen.queryByTestId('arrangement-clip-notice')).not.toBeNull());
    const editorNotice = document.querySelector('[data-sas-part="notice"]')?.textContent ?? '';
    expect(editorNotice).toMatch(/already plays exactly that/);
    expect(screen.getByTestId('arrangement-clip-notice').textContent).toBe(editorNotice);
    expect(api.applyOps).not.toHaveBeenCalled();
  });

  it('the Select / Draw tool (B) lasts the session: a remounted pane keeps it', async () => {
    const first = render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    const toggle = (): HTMLElement => document.querySelector('[data-sas-part="tool-toggle"]') as HTMLElement;
    expect(toggle().getAttribute('data-tool')).toBe('select');
    fireEvent.keyDown(editorRoot(), { key: 'b' });
    expect(toggle().getAttribute('data-tool')).toBe('draw');
    first.unmount();
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    expect(toggle().getAttribute('data-tool')).toBe('draw');
  });

  it("focus routing: the editor's keys never reach the global shortcuts, and ⌘V outside the editor pastes nothing", async () => {
    const Shortcuts = (): null => {
      useKeyboardShortcuts();
      return null;
    };
    const undo = jest.fn();
    const close = jest.fn();
    window.addEventListener('edit:undo', undo);
    window.addEventListener('closeModals', close);
    try {
      currentView = viewOf({ positionSeconds: 8 });
      api.clipboardGet = jest.fn(() => ok(kickBars(currentView.doc as ArrangementDoc)));
      render(
        <>
          <Shortcuts />
          <ArrangementPane boundProjectId="p1" />
        </>
      );
      await waitFor(() => expect(screen.queryByTestId('arrangement-clipboard')).not.toBeNull());
      // Both modifiers: the global hook reads Cmd on a Mac and Ctrl elsewhere (jsdom's navigator.platform is '').
      for (const key of ['c', 'x', 'v', 'd', 'a', 'z']) fireEvent.keyDown(editorRoot(), { key, metaKey: true, ctrlKey: true });
      fireEvent.keyDown(editorRoot(), { key: 'Escape' });
      fireEvent.keyDown(editorRoot(), { key: 'Delete' });
      fireEvent.keyDown(editorRoot(), { key: 'b' });
      expect(undo).not.toHaveBeenCalled(); // ⌘Z undid the arrangement, not the composition
      expect(close).not.toHaveBeenCalled();
      api.applyOps.mockClear();
      // Outside the editor (the composition): ⌘V is not the arranger's, ⌘Z is the composition's.
      fireEvent.keyDown(document.body, { key: 'v', metaKey: true, ctrlKey: true });
      fireEvent.keyDown(document.body, { key: 'z', metaKey: true, ctrlKey: true });
      await act(async () => {
        await Promise.resolve();
      });
      expect(api.applyOps).not.toHaveBeenCalled();
      expect(undo).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('edit:undo', undo);
      window.removeEventListener('closeModals', close);
    }
  });
});

describe('the Edit menu reaches the real editor (S-099)', () => {
  const editorRoot = (): HTMLElement => document.querySelector('[data-sas-part="arranger"]') as HTMLElement;

  beforeEach(() => {
    resetSessionToolForTests();
    api.clipboardGet = jest.fn(() => ok(null));
    api.clipboardSet = jest.fn(() => ok(true));
  });

  it('with the editor focused: Select All + Copy fill the clipboard, Paste lands one labelled batch, Undo undoes the arrangement', async () => {
    const native = jest.fn((_command: string) => Promise.resolve(true));
    const router = new EditCommandRouter({ native, song: jest.fn() });
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    act(() => editorRoot().focus());

    act(() => {
      router.route('selectAll');
    });
    act(() => {
      router.route('copy'); // after the selection rendered, as two menu picks would be
    });
    await waitFor(() => expect(api.clipboardSet).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sections' })));
    await waitFor(() => expect(screen.queryByTestId('arrangement-clipboard')).not.toBeNull());

    act(() => {
      router.route('paste');
    });
    await waitFor(() => expect(api.applyOps).toHaveBeenCalledTimes(1));
    expect(api.applyOps.mock.calls[0][2]).toMatch(/^Paste/);

    act(() => {
      router.route('undo');
    });
    await waitFor(() => expect(api.undo).toHaveBeenCalledWith('arr-1'));
    expect(native).not.toHaveBeenCalled();
  });

  it('with focus outside the pane the menu is standard editing: the arranger is untouched', async () => {
    const native = jest.fn((_command: string) => Promise.resolve(true));
    const router = new EditCommandRouter({ native, song: jest.fn() });
    render(
      <>
        <input data-testid="composition-field" />
        <ArrangementPane boundProjectId="p1" />
      </>
    );
    await screen.findByTestId('arrangement-mode');
    act(() => (screen.getByTestId('composition-field') as HTMLInputElement).focus());
    act(() => {
      router.route('copy');
      router.route('paste');
      router.route('undo');
    });
    expect(native.mock.calls.map(([c]) => c)).toEqual(['copy', 'paste', 'undo']);
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.clipboardSet).not.toHaveBeenCalled();
    expect(api.applyOps).not.toHaveBeenCalled();
    expect(api.undo).not.toHaveBeenCalled();
  });
});

describe('S-115: a calm busy indicator, never an error for waiting', () => {
  it('prep progress reads "Preparing n/m…" in the header and goes away when done — no error, no toast', async () => {
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    act(() => {
      emit('arrangement:prep-progress', { type: 'plan', total: 3, alreadyFresh: 0, toRender: 3 });
      emit('arrangement:prep-progress', { type: 'track-start', index: 1, total: 3, sceneId: 'verse', trackId: 'kick', name: 'Kick' });
    });
    expect(screen.getByTestId('arrangement-busy').textContent).toContain('Preparing 0/3…');
    act(() => emit('arrangement:prep-progress', { type: 'track-done', index: 1, total: 3, sceneId: 'verse', trackId: 'kick', stemPath: '/k.wav' }));
    expect(screen.getByTestId('arrangement-busy').textContent).toContain('Preparing 1/3…');
    act(() => emit('arrangement:prep-progress', { type: 'edge-progress', done: 1, total: 2, failed: 0 }));
    expect(screen.getByTestId('arrangement-busy').textContent).toContain('Preparing edges 1/2…');
    expect(screen.getByRole('status')).toBe(screen.getByTestId('arrangement-busy'));
    act(() => emit('arrangement:prep-progress', { type: 'done', rendered: 3, failed: 0, cancelled: false }));
    expect(screen.queryByTestId('arrangement-busy')).toBeNull();
    expect(screen.queryByTestId('arrangement-error')).toBeNull();
  });

  it('while Play waits for what it needs the indicator says it plays when ready', async () => {
    let answer: (v: unknown) => void = () => undefined;
    api.play.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    act(() => emit('arrangement:prep-progress', { type: 'track-start', index: 1, total: 2, sceneId: 'verse', trackId: 'kick', name: 'Kick' }));
    fireEvent.click(screen.getByTestId('arrangement-play'));
    await waitFor(() => expect(screen.getByTestId('arrangement-busy').textContent).toContain('Preparing 0/2… plays when ready'));
    await act(async () => {
      answer({ ok: true, data: true });
      await Promise.resolve();
    });
    act(() => emit('arrangement:prep-progress', { type: 'done', rendered: 2, failed: 0, cancelled: false }));
    await waitFor(() => expect(screen.queryByTestId('arrangement-busy')).toBeNull());
  });

  it('a render the USER started (a freeze) can\'t be interrupted: Play says so calmly — a notice, not the error bar', async () => {
    api.play.mockImplementation(() =>
      Promise.resolve({ ok: false, error: 'Track freeze render in progress', errorCode: 'TRANSITION_RENDER_IN_PROGRESS' })
    );
    render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-mode');
    fireEvent.click(screen.getByTestId('arrangement-play'));
    const notice = await screen.findByTestId('arrangement-notice');
    expect(notice.textContent).toContain('Track freeze render in progress — press Play again once it finishes.');
    expect(screen.queryByTestId('arrangement-error')).toBeNull();
  });
});

describe('S-216 (D-091): an arranger selection focuses its track in Compose', () => {
  it('a region selection names the lane touched last, with its home scene and owning panel; none clears', () => {
    const catalog = {
      tracks: [
        { id: 'kick', homeSceneId: 'verse', panelId: '@signalsandsorcery/drum-generator' },
        { id: 'lead', homeSceneId: 'hook', panelId: '@signalsandsorcery/synth-generator' },
      ],
    };
    expect(revealTargetOf({ spans: [{ trackId: 'kick' }, { trackId: 'lead' }] }, catalog)).toEqual({
      trackDbId: 'lead',
      sceneId: 'hook',
      panelId: '@signalsandsorcery/synth-generator',
    });
    expect(revealTargetOf({ spans: [{ trackId: 'gone' }] }, catalog)).toEqual({ trackDbId: 'gone', sceneId: null, panelId: null });
    expect(revealTargetOf(null, catalog)).toBeNull();
    expect(revealTargetOf({ spans: [] }, catalog)).toBeNull();
  });
});

describe('the Transitions tab on Desktop', () => {
  const scenes = ['verse', 'hook'].map((id) => ({ id, scene_type: 'normal' }));
  const pairs = [{ id: 'verse>hook', from: 'Verse', to: 'Hook', inSong: 1, bars: [1, 2], proposals: [], made: [{ id: 't1', type: 'riser', bars: 1 }], chosen: ['t1'] }];
  let finish: () => void;
  let tell: (now: { pair: string; message: string; done: number; of: number; making: string[] }) => void;
  const open = async (over: Partial<ArrangementViewState> = {}, more: object[] = []): Promise<{ stopAllDecks: jest.Mock; again: () => void }> => {
    currentView = viewOf({ arrangeMode: true, ...over });
    Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => undefined });
    const list = { projectId: 'p1', pairs, notInSong: [], left: 5, signedIn: true, making: [] as string[] };
    const ears = new Set<typeof tell>();
    tell = (now) => { list.making = now.making; ears.forEach((ear) => ear(now)); };
    Object.assign(api, { transitions: {
      list: jest.fn(() => ok(list)), choose: jest.fn(() => ok(list)), remove: jest.fn(() => ok(list)), stop: jest.fn(async () => undefined), sound: jest.fn(() => ok(new Uint8Array(44))),
      make: jest.fn(() => new Promise((resolve) => { finish = (): void => resolve({ ok: true, data: { list, made: [] } }); })),
      onProgress: (ear: typeof tell) => { ears.add(ear); return () => { ears.delete(ear); }; }, onChanged: () => () => undefined,
    } });
    Object.assign((window as unknown as { electronAPI: object }).electronAPI, {
      deck: { stopAll: jest.fn(async () => undefined) }, projectBinding: { getCurrentProject: async () => ({ project: { scenes: [...scenes, ...more] } }) },
      fileMenu: undefined,
    });
    const pane = render(<ArrangementPane boundProjectId="p1" />);
    await screen.findByTestId('arrangement-tab-transitions');
    return { stopAllDecks: stopAllDecks, again: () => pane.rerender(<ArrangementPane boundProjectId="p1" />) };
  };
  const press = (id: string): Promise<void> => act(async () => { fireEvent.click(screen.getByTestId(id)); });
  const canPress = (id: string): boolean => !(screen.getByTestId(id) as HTMLButtonElement).disabled;

  it('stops the decks once when it opens, not again for each new state of theirs', async () => {
    const { again } = await open();
    await press('arrangement-tab-transitions');
    for (let i = 0; i < 5; i++) await act(async () => again()); // the mock gives a new deck object each time, as the real context does
    expect(stopAllDecks).toHaveBeenCalledTimes(1);
  });

  it('Export and Publish wait while a transition is made, also when the tab is closed and opened meanwhile', async () => {
    await open();
    expect(canPress('arrangement-export')).toBe(true);
    await press('arrangement-tab-transitions');
    await press('transition-regenerate');
    await act(async () => tell({ pair: 'verse>hook', message: 'Mixing the song', done: 0, of: 1, making: ['verse>hook'] }));
    expect(canPress('arrangement-export')).toBe(false);
    await press('arrangement-tab-arrangement');
    expect(canPress('arrangement-export')).toBe(false);
    await press('arrangement-tab-transitions');
    expect(canPress('transition-regenerate')).toBe(false);
    await act(async () => { tell({ pair: 'verse>hook', message: '', done: 1, of: 1, making: [] }); finish(); });
    expect([canPress('arrangement-export'), canPress('transition-regenerate')]).toEqual([true, true]);
  });

  it('Export and Publish wait for one that a command makes, without the tab, and are free when it ends', async () => {
    await open();
    await act(async () => tell({ pair: 'verse>hook', message: 'Mixing the song', done: 0, of: 1, making: ['verse>hook'] }));
    expect(canPress('arrangement-export')).toBe(false);
    await act(async () => tell({ pair: 'verse>hook', message: '', done: 1, of: 1, making: [] }));
    expect(canPress('arrangement-export')).toBe(true);
  });

  it('a preview stops the Arranger too when it plays', async () => {
    await open({ playing: true });
    await press('arrangement-tab-transitions');
    expect(api.stop).not.toHaveBeenCalled();
    await press('transition-listen');
    expect(api.stop).toHaveBeenCalledTimes(1);
  });

  it.each([['no arrangement', null], ['an empty one', []], ['one of its scenes in it', ['verse']]] as const)('puts the scenes on the timeline in one press: %s', async (_what, had) => {
    pairs.length = 0;
    const seeded = had && seedDoc(catalog, had.map(asSceneId), { arrangementId: asArrangementId('arr-1'), projectId: 'p1', newId: () => `s${++n}` });
    await open({ doc: seeded });
    await press('arrangement-tab-transitions');
    await press('transitions-arrange-scenes');
    if (!seeded) { expect(api.enterMode).toHaveBeenCalledTimes(1); return; }
    const [[, ops, label]] = api.applyOps.mock.calls;
    expect(label).toBe('Arrange scenes in order');
    const after = applyOps(seeded, ops, { catalog });
    expect(after.dropped).toEqual([]);
    expect(orderedInstances(after.doc!).map((one) => String(after.doc!.variants[one.variantId]!.sceneId))).toEqual(['verse', 'hook']);
  });

  it('offers nothing to arrange for one scene and its transition scene, nor for a song that has two sections', async () => {
    scenes[1]!.scene_type = 'transition';
    await open({ doc: null });
    await press('arrangement-tab-transitions');
    expect(screen.queryByTestId('transitions-arrange-scenes')).toBeNull();
    cleanup();
    scenes[1]!.scene_type = 'normal';
    await open({ doc: seedDoc(catalog, ['verse', 'verse'].map(asSceneId), { arrangementId: asArrangementId('arr-1'), projectId: 'p1' }) });
    await press('arrangement-tab-transitions');
    expect(screen.queryByTestId('transitions-arrange-scenes')).toBeNull();
  });
});
