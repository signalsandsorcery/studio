/**
 * @jest-environment jsdom
 *
 * S-390: navigation — what a command `requires` happens first, in order: Compose on screen → its scene switched
 * (the click's own handler) → the panel opened → the row found (asking the panels through the reveal bus while it
 * is missing, as the S-216 reveal does) → scrolled to and focused. Gives up with a failure when something never
 * appears.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import type { UiCommandDescriptor, UiRequirement } from '../../../shared/ui-commands/catalogue';
import type { PluginRevealRequest } from '../../../shared/types/plugin-sdk.types';
import { Navigator } from '../navigation';
import { createInstantPerformer } from '../performers';
import { TargetRegistry } from '../registry';
import type { CommandContext, CommandDefinition, ComposeTarget } from '../types';

let now = 0;
let targets: TargetRegistry;
let reveals: PluginRevealRequest[];
let focused: Array<{ id: string; pulse: boolean }>;
let calls: string[];
let sceneId: string;
let open: Set<string>;
let onSleep: ((t: number) => void) | null;

function navigator(): Navigator {
  return new Navigator({
    targets,
    doc: document,
    sleep: async (ms: number): Promise<void> => {
      now += ms;
      onSleep?.(now);
    },
    now: (): number => now,
    emitReveal: (r: PluginRevealRequest): void => {
      reveals.push(r);
    },
    focusTrack: (id: string, pulse: boolean): void => {
      focused.push({ id, pulse });
    },
  });
}

function composeTarget(): ComposeTarget {
  return {
    currentSceneId: () => sceneId,
    selectScene: async (id: string) => {
      calls.push(`select:${id}`);
      sceneId = id;
    },
    createScene: async () => undefined,
    isPanelOpen: (id: string) => open.has(id),
    openPanel: (id: string) => {
      calls.push(`open:${id}`);
      open.add(id);
      if (!document.getElementById(`accordion-content-${id}`)) {
        const section = document.createElement('div');
        section.id = `accordion-content-${id}`;
        document.body.appendChild(section);
      }
    },
    closePanel: (id: string) => {
      open.delete(id);
    },
    expandedSections: () => [...open],
  };
}

function def(requires: UiRequirement[], panelFor?: (args: Record<string, unknown>) => string | null): CommandDefinition {
  const descriptor: UiCommandDescriptor = {
    id: 'ui.test.nav',
    title: 'nav',
    description: 'nav',
    args: { type: 'object', properties: {} },
    requires,
    effect: null,
    undo: { kind: 'view-only' },
    narration: 'nav',
    agent: true,
    timeoutMs: 1000,
  };
  return { descriptor, ...(panelFor ? { panelFor } : {}), perform: async () => ({ ok: true, changed: true }) };
}

function ctx(args: Record<string, unknown>): CommandContext {
  return {
    args,
    performance: 'instant',
    source: 'agent',
    actor: null,
    trigger: null,
    stage: createInstantPerformer().createStage(null),
    targets,
    doc: document,
    wasJustHandled: () => false,
  };
}

function addRow(sectionId: string, dbId: string, engineId: string): HTMLElement {
  let section = document.getElementById(`accordion-content-${sectionId}`);
  if (!section) {
    section = document.createElement('div');
    section.id = `accordion-content-${sectionId}`;
    document.body.appendChild(section);
  }
  const row = document.createElement('div');
  row.setAttribute('data-testid', 'sdk-track-row-wrapper');
  row.setAttribute('data-track-db-id', dbId);
  row.setAttribute('data-track-id', engineId);
  row.scrollIntoView = jest.fn();
  section.appendChild(row);
  return row;
}

beforeEach(() => {
  document.body.innerHTML = '';
  now = 0;
  targets = new TargetRegistry();
  reveals = [];
  focused = [];
  calls = [];
  sceneId = 'scene-a';
  open = new Set();
  onSleep = null;
});

describe('Navigator', () => {
  it('waits for Compose; fails target_unavailable when it never mounts', async () => {
    const r = await navigator().ensure(def(['workstation']), ctx({}));
    expect(r).toMatchObject({ ok: false, code: 'target_unavailable' });
  });

  it('a Compose that mounts while waiting is used', async () => {
    onSleep = (t: number): void => {
      if (t >= 200 && !targets.has('compose')) targets.set('compose', composeTarget());
    };
    expect(await navigator().ensure(def(['workstation']), ctx({}))).toBeNull();
  });

  it('switch scene → open panel → find row → scroll + focus, in that order', async () => {
    targets.set('compose', composeTarget());
    const row = addRow('panel-b', 'db-7', 'eng-7');
    const c = ctx({ sceneId: 'scene-b', panelId: 'panel-b', trackId: 'db-7' });
    const r = await navigator().ensure(def(['workstation', 'scene', 'panel', 'row']), c);
    expect(r).toBeNull();
    expect(calls).toEqual(['select:scene-b', 'open:panel-b']);
    expect(row.scrollIntoView).toHaveBeenCalled();
    expect(focused).toEqual([{ id: 'db-7', pulse: false }]);
    expect(c.stage.steps).toEqual(['Switch scene', 'Open panel', 'Find track']);
  });

  it('nothing to do when the scene and panel already hold', async () => {
    targets.set('compose', composeTarget());
    open.add('panel-b');
    addRow('panel-b', 'db-7', 'eng-7');
    await navigator().ensure(def(['workstation', 'scene', 'panel']), ctx({ sceneId: 'scene-a', panelId: 'panel-b' }));
    expect(calls).toEqual([]);
  });

  it('panelFor names the section (scene commands open the scene list)', async () => {
    targets.set('compose', composeTarget());
    await navigator().ensure(def(['workstation', 'panel'], () => 'scenes'), ctx({}));
    expect(calls).toEqual(['open:scenes']);
  });

  it('a missing row is asked for through the reveal bus every 250 ms, then found; its closed section opens', async () => {
    targets.set('compose', composeTarget());
    onSleep = (t: number): void => {
      if (t >= 600 && !document.querySelector('[data-track-db-id="db-9"]')) addRow('panel-c', 'db-9', 'eng-9');
    };
    const r = await navigator().ensure(def(['workstation', 'row']), ctx({ trackId: 'db-9', pulse: true }));
    expect(r).toBeNull();
    expect(reveals.length).toBeGreaterThanOrEqual(2);
    expect(reveals.every((x) => x.trackDbId === 'db-9')).toBe(true);
    expect(calls).toEqual(['open:panel-c']);
    expect(focused).toEqual([{ id: 'db-9', pulse: true }]);
  });

  it('finds a row by its engine id too', async () => {
    targets.set('compose', composeTarget());
    open.add('panel-b');
    addRow('panel-b', 'db-7', 'eng-7');
    expect(await navigator().ensure(def(['workstation', 'row']), ctx({ trackId: 'eng-7' }))).toBeNull();
    expect(focused[0].id).toBe('db-7');
  });

  it('gives up with not_found when the row never appears', async () => {
    targets.set('compose', composeTarget());
    const r = await navigator().ensure(def(['workstation', 'row']), ctx({ trackId: 'ghost' }));
    expect(r).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('fails when the scene switch never lands', async () => {
    const stuck = composeTarget();
    stuck.selectScene = async (): Promise<void> => undefined;
    targets.set('compose', stuck);
    const r = await navigator().ensure(def(['workstation', 'scene']), ctx({ sceneId: 'scene-z' }));
    expect(r).toMatchObject({ ok: false, code: 'failed' });
  });
});
