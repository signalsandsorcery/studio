/**
 * @jest-environment jsdom
 *
 * S-419 (D-223): the active transport context — the row the user last interacted with (pointerdown or focus moving
 * into it), 'scene' on load, presence only. The workstation rows carry `data-transport-context` (DeckRows).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import {
  DEFAULT_TRANSPORT_CONTEXT,
  TRANSPORT_CONTEXT_ATTR,
  TransportContextStore,
  contextOfElement,
  installTransportContextTracking,
} from '../transport-context';

let store: TransportContextStore;
let uninstall: () => void;

function rows(): { scene: HTMLElement; arrangement: HTMLElement; outside: HTMLElement; sceneButton: HTMLButtonElement; lane: HTMLElement } {
  document.body.innerHTML = `
    <header id="outside"><button>Settings</button></header>
    <div id="scene" ${TRANSPORT_CONTEXT_ATTR}="scene"><button id="sceneButton">Verse</button></div>
    <div id="arrangement" ${TRANSPORT_CONTEXT_ATTR}="arrangement"><div id="pane" tabindex="-1"><canvas id="lane"></canvas></div></div>`;
  const q = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
  return { scene: q('scene'), arrangement: q('arrangement'), outside: q('outside'), sceneButton: q('sceneButton') as HTMLButtonElement, lane: q('lane') };
}

beforeEach(() => {
  store = new TransportContextStore();
  uninstall = installTransportContextTracking(window, store);
});

afterEach(() => {
  uninstall();
  document.body.innerHTML = '';
});

describe('transport context', () => {
  it("is 'scene' on load", () => {
    expect(DEFAULT_TRANSPORT_CONTEXT).toBe('scene');
    expect(store.get()).toBe('scene');
  });

  it('a pointerdown inside a row makes it the context (also when a handler inside stops propagation)', () => {
    const r = rows();
    r.lane.addEventListener('pointerdown', (e: Event) => e.stopPropagation());
    r.lane.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(store.get()).toBe('arrangement');
    r.sceneButton.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(store.get()).toBe('scene');
  });

  it('focus moving into a row makes it the context (keyboard navigation)', () => {
    const r = rows();
    (document.getElementById('pane') as HTMLElement).focus();
    expect(store.get()).toBe('arrangement');
    r.sceneButton.focus();
    expect(store.get()).toBe('scene');
  });

  it('interaction outside both rows (the header, a modal) leaves it as it was', () => {
    const r = rows();
    r.lane.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    r.outside.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(store.get()).toBe('arrangement');
  });

  it('subscribers hear only real changes; uninstall stops the tracking', () => {
    const r = rows();
    const heard: string[] = [];
    const off = store.subscribe(() => heard.push(store.get()));
    r.lane.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    r.lane.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(heard).toEqual(['arrangement']);
    off();
    uninstall();
    r.sceneButton.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(store.get()).toBe('arrangement');
  });

  it('contextOfElement reads the nearest row', () => {
    const r = rows();
    expect(contextOfElement(r.lane)).toBe('arrangement');
    expect(contextOfElement(r.sceneButton)).toBe('scene');
    expect(contextOfElement(r.outside)).toBeNull();
    expect(contextOfElement(null)).toBeNull();
    expect(contextOfElement(window)).toBeNull();
  });
});
