/**
 * @jest-environment jsdom
 *
 * D-505 (Steve, 2026-11-14: "also, the arranger should be fully closed by default"; D-499 headless): the arranger row
 * starts folded in a fresh window (useDeckColumnResize's test pins that), and `ui.arranger.setOpen` shows / hides it
 * through the rows' own handlers: `open` sets the state (no change when it already is), omitted toggles. It is an
 * agent tool (`ui_arranger_set_open`, CLI `sas ui arranger set-open`) that runs on projects of either engine.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { CORE_UI_COMMANDS, cliCommandForCommand, findCoreCommand, toolNameForCommand } from '../../../shared/ui-commands/catalogue';
import { classifyToolForCore } from '../../../main/tools/tool-core-classification';
import { CommandBus } from '../bus';
import { createCoreCommands } from '../core-commands';
import { CursorStore } from '../cursor';
import { Navigator } from '../navigation';
import { createInstantPerformer, createNarratedPerformer } from '../performers';
import { CommandRegistry, TargetRegistry } from '../registry';
import type { ComposeTarget, WorkstationRowsTarget } from '../types';

function fakeCompose(): ComposeTarget {
  return {
    currentSceneId: (): string | null => null,
    selectScene: async (): Promise<void> => undefined,
    createScene: async (): Promise<void> => undefined,
    isPanelOpen: (): boolean => true,
    openPanel: (): void => undefined,
    closePanel: (): void => undefined,
    expandedSections: (): string[] => [],
  };
}

function fakeRows(open: boolean): WorkstationRowsTarget & { state: { open: boolean }; sets: boolean[] } {
  const state = { open };
  const sets: boolean[] = [];
  return {
    state,
    sets,
    arrangerOpen: (): boolean => state.open,
    setArrangerOpen: (o: boolean): void => {
      sets.push(o);
      state.open = o;
    },
    arrangerToggle: (): Element | null => null,
  };
}

let targets: TargetRegistry;
let bus: CommandBus;

beforeEach(() => {
  targets = new TargetRegistry();
  const registry = new CommandRegistry();
  registry.registerAll(createCoreCommands());
  const navigator = new Navigator({
    targets,
    doc: document,
    sleep: (): Promise<void> => Promise.resolve(),
    now: (): number => 0,
    emitReveal: (): void => undefined,
    focusTrack: (): void => undefined,
  });
  bus = new CommandBus({
    registry,
    targets,
    navigator,
    performers: { instant: createInstantPerformer(), narrated: createNarratedPerformer(new CursorStore(), { sleep: () => Promise.resolve() }) },
    doc: document,
    now: (): number => 0,
  });
  targets.set('compose', fakeCompose());
});

const run = (args: Record<string, unknown> = {}) => bus.dispatch('ui.arranger.setOpen', args, { source: 'agent' });

describe('D-505: ui.arranger.setOpen', () => {
  it('is an agent command and tool, view only, and runs on new-engine projects too', () => {
    const d = findCoreCommand('ui.arranger.setOpen');
    expect(d).toBeDefined();
    expect(CORE_UI_COMMANDS).toContain(d);
    expect(d!.agent).toBe(true);
    expect(d!.effect).toBeNull();
    expect(d!.undo).toEqual({ kind: 'view-only' });
    expect(toolNameForCommand('ui.arranger.setOpen')).toBe('ui_arranger_set_open');
    expect(cliCommandForCommand('ui.arranger.setOpen')).toBe('ui arranger set-open');
    expect(classifyToolForCore('ui_arranger_set_open').core).toBe('native');
  });

  it('open: true shows a closed arranger; again changes nothing', async () => {
    const rows = fakeRows(false);
    targets.set('rows', rows);
    expect((await run({ open: true })).outcome).toEqual({ ok: true, changed: true, detail: { open: true } });
    expect((await run({ open: true })).outcome).toEqual({ ok: true, changed: false, detail: { open: true } });
    expect(rows.sets).toEqual([true]);
  });

  it('open: false hides it; omitted toggles', async () => {
    const rows = fakeRows(true);
    targets.set('rows', rows);
    expect((await run({ open: false })).outcome).toMatchObject({ ok: true, changed: true, detail: { open: false } });
    expect((await run()).outcome).toMatchObject({ ok: true, changed: true, detail: { open: true } });
    expect(rows.sets).toEqual([false, true]);
  });

  it('with no workstation rows on screen it says so', async () => {
    const r = await run({ open: true });
    expect(r.outcome).toMatchObject({ ok: false });
  });
});
