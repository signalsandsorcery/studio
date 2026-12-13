/**
 * @jest-environment jsdom
 *
 * S-216 (D-091): an arranger selection focuses its track in Compose — the scene switched, the
 * panel opened, the panels asked (the owner opens a collapsed group), the row scrolled to and
 * focused (S-236: `focusTrack`, which track-focus.ts marks). Coalesced (the last selection wins), done at idle in small steps, waiting while Compose is
 * folded away (never forcing it open), giving up quietly when the row never appears.
 */
import type { PluginRevealRequest } from '../../../shared/types/plugin-sdk.types';
import { ComposeReveal, REVEAL_SETTLE_MS, REVEAL_TIMEOUT_MS, type ComposeAdapter } from '../compose-reveal';

let idleQueue: Array<() => void>;
let clock: number;
let emitted: PluginRevealRequest[];
let reveal: ComposeReveal;
let scene: string;
let opened: string[];
let openSections: Set<string>;
let scenesSelected: string[];
let adapter: ComposeAdapter;
/** S-236: the tracks focused, in order (track-focus.ts marks the last one). */
let focused: string[];

/** Run the idle callbacks queued so far (one idle period). */
function idle(rounds = 1): void {
  for (let i = 0; i < rounds; i++) {
    const due = idleQueue.splice(0);
    for (const cb of due) cb();
  }
}

function addRow(trackDbId: string): HTMLElement {
  const row = document.createElement('div');
  row.setAttribute('data-track-db-id', trackDbId);
  row.scrollIntoView = jest.fn();
  document.body.appendChild(row);
  return row;
}

beforeEach(() => {
  document.body.innerHTML = '';
  idleQueue = [];
  clock = 0;
  emitted = [];
  scene = 'verse';
  opened = [];
  openSections = new Set();
  scenesSelected = [];
  focused = [];
  reveal = new ComposeReveal({
    emitReveal: (r) => emitted.push(r),
    findRow: (id) => document.querySelector<HTMLElement>(`[data-track-db-id="${id}"]`),
    scheduleIdle: (cb) => {
      idleQueue.push(cb);
      return () => {
        idleQueue = idleQueue.filter((x) => x !== cb);
      };
    },
    now: () => clock,
    focusTrack: (id) => focused.push(id),
  });
  adapter = {
    currentSceneId: () => scene,
    selectScene: (id) => {
      scenesSelected.push(id);
      scene = id;
    },
    openPanel: (id) => {
      if (openSections.has(id)) return false; // already open: nothing happens
      openSections.add(id);
      opened.push(id);
      return true;
    },
  };
});

describe('S-216: an arranger selection focuses its track in Compose', () => {
  it('nothing happens synchronously; at idle: the scene switches, the panel opens, the row scrolls into view and is focused', () => {
    reveal.attach(adapter);
    const row = addRow('trk-lead');
    reveal.request({ trackDbId: 'trk-lead', sceneId: 'hook', panelId: 'synth' });
    expect(scenesSelected).toEqual([]); // never inside the click
    idle();
    expect(scenesSelected).toEqual(['hook']);
    expect(opened).toEqual(['synth']);
    expect(row.scrollIntoView).not.toHaveBeenCalled(); // the section it opened animates first
    clock += REVEAL_SETTLE_MS;
    idle();
    expect(opened).toEqual(['synth']); // opened once, never re-set
    expect(row.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', behavior: 'smooth' });
    expect(focused).toEqual(['trk-lead']);
    expect(reveal.waiting()).toBeNull();
  });

  it('the same scene: no switch', () => {
    reveal.attach(adapter);
    addRow('trk-kick');
    reveal.request({ trackDbId: 'trk-kick', sceneId: 'verse', panelId: 'drum' });
    idle();
    expect(scenesSelected).toEqual([]);
  });

  it('rapid selections: only the last one focuses', () => {
    reveal.attach(adapter);
    const a = addRow('a');
    const b = addRow('b');
    const c = addRow('c');
    reveal.request({ trackDbId: 'a', sceneId: 'verse' });
    reveal.request({ trackDbId: 'b', sceneId: 'hook' });
    reveal.request({ trackDbId: 'c', sceneId: 'verse' });
    expect(idleQueue).toHaveLength(1);
    idle();
    expect(scenesSelected).toEqual([]);
    expect(a.scrollIntoView).not.toHaveBeenCalled();
    expect(b.scrollIntoView).not.toHaveBeenCalled();
    expect(c.scrollIntoView).toHaveBeenCalled();
    expect(focused).toEqual(['c']);
  });

  it('a row not rendered yet (a collapsed group / the scene still loading): the panels are asked, and it focuses once it appears', () => {
    reveal.attach(adapter);
    openSections.add('synth'); // the panel is open; its group is collapsed
    reveal.request({ trackDbId: 'trk-alt-2', sceneId: 'verse', panelId: 'synth' });
    idle();
    expect(emitted).toEqual([{ trackDbId: 'trk-alt-2', requestId: expect.stringMatching(/^reveal-/) }]);
    addRow('trk-alt-2'); // the owner opened its group
    clock += 50;
    idle();
    expect(focused).toEqual(['trk-alt-2']);
  });

  it('a newer selection moves the focus; clearing the arranger selection KEEPS it (S-236: he scrolls up later)', () => {
    reveal.attach(adapter);
    addRow('a');
    addRow('b');
    reveal.request({ trackDbId: 'a', sceneId: 'verse' });
    idle();
    reveal.request({ trackDbId: 'b', sceneId: 'verse' });
    idle();
    expect(focused).toEqual(['a', 'b']);
    reveal.request(null);
    idle();
    expect(focused).toEqual(['a', 'b']); // nothing cleared, nothing re-focused
    expect(reveal.waiting()).toBeNull();
  });

  it('a deselect before the row was reached drops the waiting request (nothing is focused later)', () => {
    reveal.attach(adapter);
    reveal.request({ trackDbId: 'late', sceneId: 'verse' });
    reveal.request(null);
    addRow('late');
    idle(3);
    expect(focused).toEqual([]);
  });

  it('Compose folded away: nothing is forced open — the request waits and runs when Compose is shown', () => {
    reveal.setVisible(false);
    reveal.attach(adapter);
    const row = addRow('trk-pad');
    openSections.add('pad');
    reveal.request({ trackDbId: 'trk-pad', sceneId: 'hook', panelId: 'pad' });
    idle();
    expect(scenesSelected).toEqual([]);
    expect(reveal.waiting()).toMatchObject({ trackDbId: 'trk-pad' });
    reveal.setVisible(true);
    idle();
    expect(scenesSelected).toEqual(['hook']);
    expect(row.scrollIntoView).toHaveBeenCalled();
    expect(focused).toEqual(['trk-pad']);
  });

  it('no panel id (a legacy row): the section is found from the row and opened', () => {
    reveal.attach(adapter);
    const section = document.createElement('div');
    section.id = 'accordion-content-@signalsandsorcery/bass-generator';
    document.body.appendChild(section);
    const row = addRow('trk-sub');
    section.appendChild(row);
    reveal.request({ trackDbId: 'trk-sub', sceneId: 'verse', panelId: null });
    idle();
    expect(opened).toEqual(['@signalsandsorcery/bass-generator']);
    clock += REVEAL_SETTLE_MS;
    idle();
    expect(row.scrollIntoView).toHaveBeenCalled();
    expect(focused).toEqual(['trk-sub']);
  });

  it('Compose not mounted: the request waits for it to attach', () => {
    const row = addRow('trk-bass');
    reveal.request({ trackDbId: 'trk-bass', sceneId: 'verse' });
    idle();
    expect(reveal.waiting()).not.toBeNull();
    reveal.attach(adapter);
    idle();
    expect(row.scrollIntoView).toHaveBeenCalled();
    expect(focused).toEqual(['trk-bass']);
  });

  it('a row that never appears: it gives up quietly after the timeout', () => {
    reveal.attach(adapter);
    reveal.request({ trackDbId: 'ghost', sceneId: 'verse' });
    idle();
    clock += REVEAL_TIMEOUT_MS + 1;
    idle();
    expect(reveal.waiting()).toBeNull();
    expect(idleQueue).toHaveLength(0);
  });
});
