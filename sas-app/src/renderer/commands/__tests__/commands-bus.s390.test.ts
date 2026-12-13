/**
 * @jest-environment jsdom
 *
 * S-390: the command bus — unknown / invalid commands, the performer, agent commands one at a time (local
 * gestures never wait behind them), the dedupe moved here from the Edit menu router (DEDUPE_MS, opt-in through
 * ctx.wasJustHandled), reports and the "performing" view.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import type { UiCommandDescriptor } from '../../../shared/ui-commands/catalogue';
import { CommandBus, DEDUPE_MS } from '../bus';
import { Navigator } from '../navigation';
import { createInstantPerformer, createNarratedPerformer } from '../performers';
import { CommandRegistry, TargetRegistry } from '../registry';
import { CursorStore } from '../cursor';
import type { CommandContext, CommandDefinition, CommandOutcome, CommandReport } from '../types';

function descriptor(id: string, extra: Partial<UiCommandDescriptor> = {}): UiCommandDescriptor {
  return {
    id,
    title: id,
    description: id,
    args: { type: 'object', properties: { n: { type: 'number', description: 'n' } } },
    requires: [],
    effect: null,
    undo: { kind: 'view-only' },
    narration: id,
    agent: true,
    timeoutMs: 1000,
    ...extra,
  };
}

let now = 0;
let registry: CommandRegistry;
let bus: CommandBus;

function makeBus(): CommandBus {
  const targets = new TargetRegistry();
  const navigator = new Navigator({
    targets,
    doc: document,
    sleep: (): Promise<void> => Promise.resolve(),
    now: (): number => now,
    emitReveal: (): void => undefined,
    focusTrack: (): void => undefined,
  });
  return new CommandBus({
    registry,
    targets,
    navigator,
    performers: { instant: createInstantPerformer(), narrated: createNarratedPerformer(new CursorStore(), { sleep: () => Promise.resolve() }) },
    doc: document,
    now: (): number => now,
  });
}

beforeEach(() => {
  now = 1000;
  registry = new CommandRegistry();
  bus = makeBus();
});

describe('CommandBus', () => {
  it('reports an unknown command without throwing', async () => {
    const r = await bus.dispatch('ui.nope.never', {}, { source: 'agent' });
    expect(r.status).toBe('unknown');
    expect(r.outcome).toEqual({ ok: false, code: 'unknown_command', error: expect.any(String) });
  });

  it('rejects arguments that break the schema before performing', async () => {
    const perform = jest.fn(async (): Promise<CommandOutcome> => ({ ok: true, changed: true }));
    registry.register({ descriptor: descriptor('ui.test.args', { args: { type: 'object', properties: { n: { type: 'number', description: 'n', maximum: 1 } }, required: ['n'] } }), perform });
    expect((await bus.dispatch('ui.test.args', {}, { source: 'agent' })).outcome).toMatchObject({ ok: false, code: 'invalid_args' });
    expect((await bus.dispatch('ui.test.args', { n: 2 }, { source: 'agent' })).outcome).toMatchObject({ ok: false, code: 'invalid_args' });
    expect(perform).not.toHaveBeenCalled();
  });

  it('performs with the requested performer and reports its steps', async () => {
    registry.register({
      descriptor: descriptor('ui.test.steps'),
      perform: async (ctx: CommandContext): Promise<CommandOutcome> => {
        await ctx.stage.step('one', null);
        await ctx.stage.step('two', null);
        return { ok: true, changed: true, detail: { narrated: ctx.stage.narrated } };
      },
    });
    const instant = await bus.dispatch('ui.test.steps', {}, { source: 'agent', performance: 'instant' });
    const narrated = await bus.dispatch('ui.test.steps', {}, { source: 'agent', performance: 'narrated' });
    expect(instant).toMatchObject({ status: 'performed', performance: 'instant', steps: ['one', 'two'], outcome: { ok: true, detail: { narrated: false } } });
    expect(narrated).toMatchObject({ status: 'performed', performance: 'narrated', steps: ['one', 'two'], outcome: { ok: true, detail: { narrated: true } } });
  });

  it('runs agent commands one at a time; a keyboard gesture does not wait behind them', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    registry.register({
      descriptor: descriptor('ui.test.slow'),
      perform: async (): Promise<CommandOutcome> => {
        order.push('slow:start');
        await gate;
        order.push('slow:end');
        return { ok: true, changed: true };
      },
    });
    registry.register({
      descriptor: descriptor('ui.test.fast'),
      perform: async (ctx: CommandContext): Promise<CommandOutcome> => {
        order.push(`fast:${ctx.source}`);
        return { ok: true, changed: true };
      },
    });
    const a = bus.dispatch('ui.test.slow', {}, { source: 'agent' });
    const b = bus.dispatch('ui.test.fast', {}, { source: 'agent' });
    const k = bus.dispatch('ui.test.fast', {}, { source: 'keyboard' });
    await k;
    await Promise.resolve();
    expect(order).toEqual(['fast:keyboard', 'slow:start']); // the gesture ran while the agent's command still waits
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['fast:keyboard', 'slow:start', 'slow:end', 'fast:agent']);
  });

  it('a command without requirements performs synchronously within the dispatch (shortcuts keep their timing)', () => {
    let ran = false;
    registry.register({
      descriptor: descriptor('ui.test.sync'),
      perform: async (): Promise<CommandOutcome> => {
        ran = true;
        return { ok: true, changed: true };
      },
    });
    void bus.dispatch('ui.test.sync', {}, { source: 'keyboard' });
    expect(ran).toBe(true);
  });

  it('dedupe: another source handling the same command within DEDUPE_MS shows as wasJustHandled (once)', async () => {
    const seen: boolean[] = [];
    registry.register({
      descriptor: descriptor('ui.test.edit'),
      perform: async (ctx: CommandContext): Promise<CommandOutcome> => {
        seen.push(ctx.wasJustHandled());
        return { ok: true, changed: true };
      },
    });
    bus.markHandled('ui.test.edit', {}, 'keyboard');
    now += DEDUPE_MS - 1;
    const first = await bus.dispatch('ui.test.edit', {}, { source: 'menu' });
    expect(first.status).toBe('deduped');
    // the same source twice is not a duplicate
    const again = await bus.dispatch('ui.test.edit', {}, { source: 'menu' });
    expect(again.status).toBe('performed');
    bus.markHandled('ui.test.edit', {}, 'keyboard');
    now += DEDUPE_MS;
    const late = await bus.dispatch('ui.test.edit', {}, { source: 'menu' });
    expect(late.status).toBe('performed');
    expect(seen).toEqual([true, false, false]);
  });

  it('a command that never asks is never deduped', async () => {
    registry.register({ descriptor: descriptor('ui.test.plain'), perform: async (): Promise<CommandOutcome> => ({ ok: true, changed: true }) });
    bus.markHandled('ui.test.plain', {}, 'keyboard');
    expect((await bus.dispatch('ui.test.plain', {}, { source: 'menu' })).status).toBe('performed');
  });

  it('reports to listeners, exposes the command being performed, and turns a throw into a failed report', async () => {
    const reports: CommandReport[] = [];
    bus.onReport((r: CommandReport) => reports.push(r));
    let during: unknown = null;
    registry.register({
      descriptor: descriptor('ui.test.watch'),
      perform: async (): Promise<CommandOutcome> => {
        during = bus.performing();
        return { ok: true, changed: false };
      },
    });
    registry.register({
      descriptor: descriptor('ui.test.throws'),
      perform: async (): Promise<CommandOutcome> => {
        throw new Error('boom');
      },
    });
    await bus.dispatch('ui.test.watch', {}, { source: 'orchestrator' });
    const thrown = await bus.dispatch('ui.test.throws', {}, { source: 'agent' });
    expect(during).toEqual({ commandId: 'ui.test.watch', source: 'orchestrator' });
    expect(bus.performing()).toBeNull();
    expect(thrown).toMatchObject({ status: 'failed', outcome: { ok: false, code: 'failed', error: 'boom' } });
    expect(reports.map((r) => r.commandId)).toEqual(['ui.test.watch', 'ui.test.throws']);
  });

  it('the registry refuses ids that are not ui.<noun>.<verb>', () => {
    const def: CommandDefinition = { descriptor: descriptor('scene.select'), perform: async () => ({ ok: true, changed: false }) };
    expect(() => registry.register(def)).toThrow(/invalid command id/);
  });
});
