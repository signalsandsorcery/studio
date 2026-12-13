/**
 * @jest-environment jsdom
 *
 * S-390: ui_view_state is PRESENCE (design D invariant 6): what is on screen — read from the targets components
 * lend and the DOM — never project document state, and it never calls main (no IPC, no DB, no engine).
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { TargetRegistry } from '../registry';
import { readViewState } from '../view-state';
import type { UiViewState } from '../../../shared/ui-commands/protocol';

const PRESENCE_KEYS: Array<keyof UiViewState> = [
  'page',
  'decks',
  'composeSceneId',
  'expandedSections',
  'focusedTrackId',
  'drawers',
  'rows',
  'arrangerSelection',
  'modals',
  'performing',
  'transportContext', // S-419: the active transport row
];

function row(sectionId: string, dbId: string, opts: { generating?: boolean; prompt?: string; drawer?: boolean } = {}): void {
  let section = document.getElementById(`accordion-content-${sectionId}`);
  if (!section) {
    section = document.createElement('div');
    section.id = `accordion-content-${sectionId}`;
    document.body.appendChild(section);
  }
  const wrapper = document.createElement('div');
  wrapper.setAttribute('data-testid', 'sdk-track-row-wrapper');
  wrapper.setAttribute('data-track-db-id', dbId);
  wrapper.setAttribute('data-track-id', `eng-${dbId}`);
  wrapper.setAttribute('data-track-role', 'basses');
  const input = document.createElement('input');
  input.setAttribute('data-testid', 'sdk-prompt-input');
  input.value = opts.prompt ?? '';
  input.disabled = opts.generating === true;
  wrapper.appendChild(input);
  const gen = document.createElement('button');
  gen.setAttribute('data-testid', 'sdk-generate-button');
  gen.title = opts.generating ? 'Generating...' : 'Generate MIDI';
  wrapper.appendChild(gen);
  if (opts.drawer) {
    const drawer = document.createElement('div');
    drawer.setAttribute('data-testid', 'sdk-track-drawer');
    wrapper.appendChild(drawer);
  }
  section.appendChild(wrapper);
}

let targets: TargetRegistry;
beforeEach(() => {
  document.body.innerHTML = '';
  targets = new TargetRegistry();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('readViewState', () => {
  it('off the workstation: page other, nothing open', () => {
    const v = readViewState({ doc: document, targets, focusedTrackId: () => null, performing: () => null });
    expect(v).toEqual({
      page: 'other',
      decks: [],
      composeSceneId: null,
      expandedSections: [],
      focusedTrackId: null,
      drawers: [],
      rows: [],
      arrangerSelection: null,
      modals: [],
      performing: null,
      transportContext: 'scene',
    });
  });

  it('reads presence from the targets and the DOM', () => {
    targets.set('compose', {
      currentSceneId: () => 'scene-1',
      selectScene: async () => undefined,
      createScene: async () => undefined,
      isPanelOpen: () => true,
      openPanel: () => undefined,
      closePanel: () => undefined,
      expandedSections: () => ['panel-a'],
    });
    targets.set('decks', { decks: () => [{ deckId: 'loop-a', selectedSceneId: 'scene-1', playing: true }] });
    targets.set('arranger', { selection: () => ({ instanceId: 'i-1' }) });
    row('panel-a', 'db-1', { prompt: 'deep sub', generating: true, drawer: true });
    row('panel-a', 'db-2', { prompt: '' });
    const modal = document.createElement('div');
    modal.setAttribute('data-testid', 'settings-modal');
    document.body.appendChild(modal);

    const v = readViewState({ doc: document, targets, focusedTrackId: () => 'db-2', performing: () => ({ commandId: 'ui.track.mute', source: 'agent' }) });
    expect(Object.keys(v).sort()).toEqual([...PRESENCE_KEYS].sort());
    expect(v.page).toBe('workstation');
    expect(v.composeSceneId).toBe('scene-1');
    expect(v.decks).toEqual([{ deckId: 'loop-a', selectedSceneId: 'scene-1', playing: true }]);
    expect(v.rows).toEqual([
      { trackDbId: 'db-1', trackId: 'eng-db-1', role: 'basses', panelId: 'panel-a', generating: true, prompt: 'deep sub', focused: false, drawerOpen: true },
      { trackDbId: 'db-2', trackId: 'eng-db-2', role: 'basses', panelId: 'panel-a', generating: false, prompt: '', focused: true, drawerOpen: false },
    ]);
    expect(v.drawers).toEqual(['db-1']);
    expect(v.modals).toEqual(['settings-modal']);
    expect(v.arrangerSelection).toEqual({ instanceId: 'i-1' });
    expect(v.performing).toEqual({ commandId: 'ui.track.mute', source: 'agent' });
  });

  it('never reaches main: it runs with no electronAPI at all and touches no IPC', () => {
    const invoke = jest.fn();
    (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy({}, { get: () => invoke });
    row('panel-a', 'db-1');
    readViewState({ doc: document, targets, focusedTrackId: () => null, performing: () => null });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('a throwing arranger target reads as no selection', () => {
    targets.set('arranger', {
      selection: () => {
        throw new Error('gone');
      },
    });
    expect(readViewState({ doc: document, targets, focusedTrackId: () => null, performing: () => null }).arrangerSelection).toBeNull();
  });
});
