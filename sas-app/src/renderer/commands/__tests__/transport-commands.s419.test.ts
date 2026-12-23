/**
 * @jest-environment jsdom
 *
 * S-419 (D-223): the transport commands Space dispatches — ui.transport.toggle (the active row), ui.arrangement.play
 * / .stop / .toggle (the arrangement row's own Play/Stop handlers with its S-192 queued-Play and S-255 freeze rules)
 * and ui.scene.playToggle (the selected scene on loop-a through the deck's Play button). Real bus, fake targets.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { CORE_UI_COMMANDS, cliCommandForCommand, toolNameForCommand } from '../../../shared/ui-commands/catalogue';
import { CommandBus } from '../bus';
import { createCoreCommands } from '../core-commands';
import { CursorStore } from '../cursor';
import { Navigator } from '../navigation';
import { createInstantPerformer, createNarratedPerformer } from '../performers';
import { CommandRegistry, TargetRegistry } from '../registry';
import { resetTransportContextForTests } from '../transport-context';
import type { ArrangementTransportTarget, ComposeTarget, DeckTarget } from '../types';

interface FakeArrangement extends ArrangementTransportTarget {
  state: { playing: boolean; pending: boolean; freezing: boolean; hasDoc: boolean };
  play: jest.Mock<Promise<void>, []>;
  stop: jest.Mock<Promise<void>, []>;
}

function fakeArrangement(init: Partial<FakeArrangement['state']> = {}): FakeArrangement {
  const state = { playing: false, pending: false, freezing: false, hasDoc: true, ...init };
  return {
    state,
    isPlaying: (): boolean => state.playing,
    isPending: (): boolean => state.pending,
    justEnded: () => false,
    freezeBusy: (): boolean => state.freezing,
    canPlay: (): boolean => state.hasDoc,
    play: jest.fn(async (): Promise<void> => {
      state.playing = true;
    }),
    stop: jest.fn(async (): Promise<void> => {
      state.playing = false;
      state.pending = false;
    }),
    playButton: (): Element | null => null,
  };
}

interface FakeDeck extends DeckTarget {
  state: { playing: boolean; refuse: boolean };
  togglePlay: jest.Mock<Promise<void>, []>;
}

/** The deck's Play button: `refuse` = runDeckPlay refused (busy) — the button's notice shows, nothing plays. */
function fakeDeck(init: Partial<FakeDeck['state']> = {}): FakeDeck {
  const state = { playing: false, refuse: false, ...init };
  return {
    state,
    isPlaying: (): boolean => state.playing,
    togglePlay: jest.fn(async (): Promise<void> => {
      if (state.playing) state.playing = false;
      else if (!state.refuse) state.playing = true;
    }),
    playButton: (): Element | null => null,
  };
}

function fakeCompose(scene: { id: string | null }): ComposeTarget & { selectScene: jest.Mock<Promise<void>, [string]> } {
  return {
    currentSceneId: (): string | null => scene.id,
    selectScene: jest.fn(async (id: string): Promise<void> => {
      scene.id = id;
    }),
    createScene: async (): Promise<void> => undefined,
    isPanelOpen: (): boolean => true,
    openPanel: (): void => undefined,
    closePanel: (): void => undefined,
    expandedSections: (): string[] => [],
  };
}

let targets: TargetRegistry;
let bus: CommandBus;

beforeEach(() => {
  resetTransportContextForTests();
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
});

const run = (id: string, args: Record<string, unknown> = {}) => bus.dispatch(id, args, { source: 'keyboard' });

describe('ui.arrangement.*: the arrangement row Play/Stop button', () => {
  it('toggle just after the song has ended by itself was a Stop: nothing plays', async () => {
    const a = fakeArrangement();
    a.justEnded = () => true;
    targets.set('arrangement-transport', a);
    expect((await run('ui.arrangement.toggle')).outcome).toMatchObject({ ok: true });
    expect(a.play).not.toHaveBeenCalled();
  });

  it('toggle plays an idle arrangement, then stops it', async () => {
    const a = fakeArrangement();
    targets.set('arrangement-transport', a);
    expect((await run('ui.arrangement.toggle')).outcome).toEqual({
      ok: true,
      changed: true,
      detail: { context: 'arrangement', action: 'started', playing: true, pending: false },
    });
    expect((await run('ui.arrangement.toggle')).outcome).toMatchObject({ ok: true, changed: true, detail: { action: 'stopped', playing: false } });
    expect(a.play).toHaveBeenCalledTimes(1);
    expect(a.stop).toHaveBeenCalledTimes(1);
  });

  it('S-192: a queued Play is cancelled like a playing one is stopped', async () => {
    const a = fakeArrangement({ pending: true });
    targets.set('arrangement-transport', a);
    expect((await run('ui.arrangement.toggle')).outcome).toMatchObject({ ok: true, changed: true, detail: { action: 'stopped' } });
    expect(a.stop).toHaveBeenCalledTimes(1);
    expect(a.play).not.toHaveBeenCalled();
  });

  it('S-255: never starts Play during a freeze (a refusal with plain words); a playing one still stops', async () => {
    const a = fakeArrangement({ freezing: true });
    targets.set('arrangement-transport', a);
    const r = await run('ui.arrangement.toggle');
    expect(r.status).toBe('failed');
    expect(r.outcome).toMatchObject({ ok: false, code: 'failed', error: expect.stringContaining('freeze') });
    expect(a.play).not.toHaveBeenCalled();
    a.state.playing = true;
    expect((await run('ui.arrangement.toggle')).outcome).toMatchObject({ ok: true, detail: { action: 'stopped' } });
  });

  it('no arrangement yet, or no arrangement row: target_unavailable', async () => {
    expect((await run('ui.arrangement.toggle')).outcome).toMatchObject({ ok: false, code: 'target_unavailable' });
    targets.set('arrangement-transport', fakeArrangement({ hasDoc: false }));
    expect((await run('ui.arrangement.play')).outcome).toMatchObject({ ok: false, code: 'target_unavailable' });
  });

  it('play is a no-op when it plays or a Play is queued', async () => {
    const a = fakeArrangement({ pending: true });
    targets.set('arrangement-transport', a);
    expect((await run('ui.arrangement.play')).outcome).toMatchObject({ ok: true, changed: false });
    expect(a.play).not.toHaveBeenCalled();
  });

  it('stop is sent even when the row reads stopped (a Play just asked for may not show yet); changed says it was idle', async () => {
    const a = fakeArrangement();
    targets.set('arrangement-transport', a);
    expect((await run('ui.arrangement.stop')).outcome).toEqual({
      ok: true,
      changed: false,
      detail: { context: 'arrangement', action: 'already-stopped', playing: false },
    });
    expect(a.stop).toHaveBeenCalledTimes(1);
  });
});

describe('ui.scene.playToggle: the selected scene on loop-a', () => {
  it('toggles the deck through its Play button', async () => {
    const d = fakeDeck();
    targets.set('deck:loop-a', d);
    targets.set('compose', fakeCompose({ id: 'verse' }));
    expect((await run('ui.scene.playToggle')).outcome).toEqual({
      ok: true,
      changed: true,
      detail: { context: 'scene', sceneId: 'verse', action: 'started', playing: true },
    });
    expect((await run('ui.scene.playToggle')).outcome).toMatchObject({ ok: true, detail: { action: 'stopped', playing: false } });
    expect(d.togglePlay).toHaveBeenCalledTimes(2);
  });

  it('`playing` sets the state: no click when it already is', async () => {
    const d = fakeDeck({ playing: true });
    targets.set('deck:loop-a', d);
    expect((await run('ui.scene.playToggle', { playing: true })).outcome).toMatchObject({ ok: true, changed: false, detail: { playing: true } });
    expect(d.togglePlay).not.toHaveBeenCalled();
  });

  it('sceneId selects that scene first (as a click on its card) and plays it', async () => {
    const d = fakeDeck();
    const scene = { id: 'verse' as string | null };
    const compose = fakeCompose(scene);
    targets.set('deck:loop-a', d);
    targets.set('compose', compose);
    expect((await run('ui.scene.playToggle', { sceneId: 'hook' })).outcome).toMatchObject({ ok: true, changed: true, detail: { sceneId: 'hook', playing: true } });
    expect(compose.selectScene).toHaveBeenCalledWith('hook');
    // already playing, a new scene: switched, kept playing (no Stop)
    expect((await run('ui.scene.playToggle', { sceneId: 'verse' })).outcome).toMatchObject({ ok: true, changed: true, detail: { sceneId: 'verse', playing: true } });
    expect(d.togglePlay).toHaveBeenCalledTimes(1);
  });

  it('a busy refusal leaves the deck stopped and says so (the button shows its own notice)', async () => {
    const d = fakeDeck({ refuse: true });
    targets.set('deck:loop-a', d);
    expect((await run('ui.scene.playToggle', { playing: true })).outcome).toMatchObject({ ok: true, detail: { action: 'started', playing: false } });
    expect(d.togglePlay).toHaveBeenCalledTimes(1);
  });

  it('no deck on screen: target_unavailable', async () => {
    expect((await run('ui.scene.playToggle')).outcome).toMatchObject({ ok: false, code: 'target_unavailable' });
  });
});

describe('ui.transport.toggle: the active row', () => {
  it("auto follows the transport-context store (default 'scene')", async () => {
    const store = resetTransportContextForTests();
    const a = fakeArrangement();
    const d = fakeDeck();
    targets.set('arrangement-transport', a);
    targets.set('deck:loop-a', d);
    expect((await run('ui.transport.toggle')).outcome).toMatchObject({ ok: true, detail: { context: 'scene', action: 'started' } });
    store.set('arrangement');
    expect((await run('ui.transport.toggle', { context: 'auto' })).outcome).toMatchObject({ ok: true, detail: { context: 'arrangement', action: 'started' } });
    expect(a.play).toHaveBeenCalledTimes(1);
    expect(d.togglePlay).toHaveBeenCalledTimes(1);
  });

  it('an explicit context wins over the store', async () => {
    const a = fakeArrangement();
    const d = fakeDeck();
    targets.set('arrangement-transport', a);
    targets.set('deck:loop-a', d);
    expect((await run('ui.transport.toggle', { context: 'arrangement' })).outcome).toMatchObject({ detail: { context: 'arrangement' } });
    expect(d.togglePlay).not.toHaveBeenCalled();
  });

  it('rejects an unknown context before performing', async () => {
    expect((await run('ui.transport.toggle', { context: 'cloud' })).outcome).toMatchObject({ ok: false, code: 'invalid_args' });
  });
});

describe('the manifest names (agents, CLI)', () => {
  it('every transport command is agent-facing, with a snake_case tool and a kebab-case CLI', () => {
    const names = CORE_UI_COMMANDS.filter((d) => /^ui\.(transport|arrangement)\.|^ui\.scene\.playToggle$/.test(d.id)).map((d) => [
      d.id,
      d.agent,
      toolNameForCommand(d.id),
      cliCommandForCommand(d.id),
    ]);
    expect(names).toEqual([
      ['ui.transport.toggle', true, 'ui_transport_toggle', 'ui transport toggle'],
      ['ui.arrangement.play', true, 'ui_arrangement_play', 'ui arrangement play'],
      ['ui.arrangement.stop', true, 'ui_arrangement_stop', 'ui arrangement stop'],
      ['ui.arrangement.toggle', true, 'ui_arrangement_toggle', 'ui arrangement toggle'],
      ['ui.scene.playToggle', true, 'ui_scene_play_toggle', 'ui scene play-toggle'],
    ]);
  });
});
