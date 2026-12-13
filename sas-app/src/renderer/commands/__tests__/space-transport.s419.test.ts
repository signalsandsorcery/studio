/**
 * @jest-environment jsdom
 *
 * S-419 (D-223): Space as the transport key — the pure half. The key filter (what Space is ours: never a typing
 * target, a natively-activating focus, an open modal, a modifier chord or an already-handled key; auto-repeat is
 * swallowed) and the single/double-press machine (the first press acts at once; a second within
 * DOUBLE_SPACE_WINDOW_MS converts to the selected scene; no third-press semantics).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  DOUBLE_SPACE_WINDOW_MS,
  SpaceTransportMachine,
  spaceDisposition,
  type SpaceKeyEvent,
  type SpaceSnapshot,
  type TransportDispatch,
} from '../space-transport';

function key(target: EventTarget | null, extra: Partial<SpaceKeyEvent> = {}): SpaceKeyEvent {
  return { key: ' ', repeat: false, metaKey: false, ctrlKey: false, altKey: false, defaultPrevented: false, target, ...extra };
}

function mount(html: string): HTMLElement {
  const host = document.createElement('div');
  host.innerHTML = html;
  document.body.appendChild(host);
  return host;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('spaceDisposition: which Space is the transport key', () => {
  it('Space on the body (focus after a click) or on a plain focusable region is ours', () => {
    expect(spaceDisposition(key(document.body), document)).toBe('transport');
    const pane = mount('<div tabindex="-1" data-testid="arrangement-pane"><div class="lane">x</div></div>').querySelector('[data-testid="arrangement-pane"]');
    expect(spaceDisposition(key(pane), document)).toBe('transport');
    expect(spaceDisposition(key(null), document)).toBe('transport');
  });

  it('other keys are not Space', () => {
    expect(spaceDisposition(key(document.body, { key: 'Enter' }), document)).toBe('not-space');
    expect(spaceDisposition(key(document.body, { key: 'Spacebar' }), document)).toBe('not-space');
  });

  it('typing targets keep their Space: input, textarea, select, contentEditable', () => {
    const host = mount(
      '<input id="i"/><textarea id="t"></textarea><select id="s"><option>a</option></select><div id="c" contenteditable="true"><span id="cc">x</span></div>'
    );
    for (const id of ['i', 't', 's', 'c', 'cc']) {
      expect(spaceDisposition(key(host.querySelector(`#${id}`)), document)).toBe('not-ours');
    }
  });

  it('a fader (input type=range) neither types nor activates: Space stays the transport key there; a checkbox keeps it', () => {
    const host = mount('<input id="r" type="range"/><input id="cb" type="checkbox"/>');
    expect(spaceDisposition(key(host.querySelector('#r')), document)).toBe('transport');
    expect(spaceDisposition(key(host.querySelector('#cb')), document)).toBe('not-ours');
  });

  it('a focused element that activates on Space itself keeps it: buttons, tabs, scene cards, accordion headers, selects', () => {
    const host = mount(`
      <button id="b">Play</button>
      <div id="tab" role="tab" tabindex="0">Arrangement</div>
      <div id="card" role="button" tabindex="0" data-testid="scene-card">Verse</div>
      <div id="acc" role="button" tabindex="0" data-testid="accordion-header-drum">Drums</div>
      <div role="listbox"><div id="opt" role="option" tabindex="0">a</div></div>
      <button id="sel" aria-haspopup="listbox"><span id="inner">C minor</span></button>
      <div id="chk" role="checkbox" tabindex="0"></div>
      <div id="mi" role="menuitem" tabindex="0"></div>
      <a id="link" href="#x">link</a>
    `);
    for (const id of ['b', 'tab', 'card', 'acc', 'opt', 'sel', 'inner', 'chk', 'mi', 'link']) {
      expect([id, spaceDisposition(key(host.querySelector(`#${id}`)), document)]).toEqual([id, 'not-ours']);
    }
  });

  it('an open modal or dialog takes Space away; a hidden one does not', () => {
    const host = mount('<div id="m" role="dialog">Settings</div>');
    expect(spaceDisposition(key(document.body), document)).toBe('not-ours');
    (host.querySelector('#m') as HTMLElement).style.display = 'none';
    expect(spaceDisposition(key(document.body), document)).toBe('transport');
    mount('<div data-testid="export-modal"></div>');
    expect(spaceDisposition(key(document.body), document)).toBe('not-ours');
  });

  it('Cmd / Ctrl / Alt + Space are not ours', () => {
    expect(spaceDisposition(key(document.body, { metaKey: true }), document)).toBe('not-ours');
    expect(spaceDisposition(key(document.body, { ctrlKey: true }), document)).toBe('not-ours');
    expect(spaceDisposition(key(document.body, { altKey: true }), document)).toBe('not-ours');
  });

  it('a key a component already handled (preventDefault) is not ours', () => {
    expect(spaceDisposition(key(document.body, { defaultPrevented: true }), document)).toBe('not-ours');
  });

  it('auto-repeat of our Space is swallowed; in a text field it still types', () => {
    expect(spaceDisposition(key(document.body, { repeat: true }), document)).toBe('repeat');
    const input = mount('<input id="i"/>').querySelector('#i');
    expect(spaceDisposition(key(input, { repeat: true }), document)).toBe('not-ours');
  });
});

describe('SpaceTransportMachine: single and double presses', () => {
  const ARR_IDLE: SpaceSnapshot = { context: 'arrangement', arrangementActive: false };
  const ARR_PLAYING: SpaceSnapshot = { context: 'arrangement', arrangementActive: true };
  const SCENE: SpaceSnapshot = { context: 'scene', arrangementActive: false };
  const toggle = (context: string): TransportDispatch => ({ commandId: 'ui.transport.toggle', args: { context } });
  const STOP_ARR: TransportDispatch = { commandId: 'ui.arrangement.stop', args: {} };
  const PLAY_SCENE: TransportDispatch = { commandId: 'ui.scene.playToggle', args: { playing: true } };

  let m: SpaceTransportMachine;
  beforeEach(() => {
    m = new SpaceTransportMachine();
  });

  it('the window is 300 ms (a named constant Steve tunes by feel)', () => {
    expect(DOUBLE_SPACE_WINDOW_MS).toBe(300);
  });

  it('a single press toggles the active context at once', () => {
    expect(m.press(1000, ARR_IDLE)).toEqual([toggle('arrangement')]);
    expect(m.press(5000, SCENE)).toEqual([toggle('scene')]);
  });

  it('double after a press that STARTED the arrangement: stop it, then play the selected scene', () => {
    expect(m.press(1000, ARR_IDLE)).toEqual([toggle('arrangement')]);
    expect(m.press(1200, ARR_PLAYING)).toEqual([STOP_ARR, PLAY_SCENE]);
  });

  it('double after a press that STOPPED the arrangement: play the selected scene, never restart the arrangement', () => {
    expect(m.press(1000, ARR_PLAYING)).toEqual([toggle('arrangement')]);
    expect(m.press(1100, ARR_IDLE)).toEqual([PLAY_SCENE]);
  });

  it('double in the scene row: the second press is swallowed (the first already toggled the selected scene)', () => {
    expect(m.press(1000, SCENE)).toEqual([toggle('scene')]);
    expect(m.press(1150, SCENE)).toEqual([]);
  });

  it('double across contexts: the FIRST press decides the conversion', () => {
    expect(m.press(1000, ARR_IDLE)).toEqual([toggle('arrangement')]);
    // the pointer moved to the scene row between the presses
    expect(m.press(1200, SCENE)).toEqual([STOP_ARR, PLAY_SCENE]);
    m.reset();
    expect(m.press(3000, SCENE)).toEqual([toggle('scene')]);
    expect(m.press(3100, ARR_PLAYING)).toEqual([]);
  });

  it('the window edge: 300 ms is a double, 301 ms is two singles', () => {
    m.press(1000, SCENE);
    expect(m.press(1300, SCENE)).toEqual([]);
    m.press(2000, SCENE);
    expect(m.press(2301, SCENE)).toEqual([toggle('scene')]);
  });

  it('no third-press semantics: the press after a pair is a new first press', () => {
    m.press(1000, ARR_IDLE);
    m.press(1100, ARR_PLAYING);
    expect(m.press(1200, ARR_IDLE)).toEqual([toggle('arrangement')]);
    expect(m.press(1300, ARR_PLAYING)).toEqual([STOP_ARR, PLAY_SCENE]);
  });

  it('a custom window', () => {
    const slow = new SpaceTransportMachine(500);
    slow.press(0, SCENE);
    expect(slow.press(450, SCENE)).toEqual([]);
  });
});
