/** @jest-environment jsdom */
/** `ui.chords.preview` presses the real Preview button; the player behind it is a stand-in without sound. */
import React from 'react';
import { render } from '@testing-library/react';

type Listener = (event: { type: string; barIndex?: number; totalBars?: number; message?: string }) => void;
const mockHeard: string[][] = [];
let mockError: string | null = null;
jest.mock('../../services/chord-preview-player', () => ({
  ChordPreviewPlayer: class {
    private readonly listeners = new Set<Listener>();
    private on = false;
    private tell(event: Parameters<Listener>[0]): void { for (const listener of [...this.listeners]) listener(event); }
    isPlaying(): boolean { return this.on; }
    addListener(listener: Listener): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
    async play({ segments }: { segments: { symbol: string }[] }): Promise<void> {
      await Promise.resolve();
      if (mockError) { this.tell({ type: 'error', message: mockError }); return; }
      mockHeard.push(segments.map(({ symbol }) => symbol));
      this.on = true;
      this.tell({ type: 'start', barIndex: 0, totalBars: 2 });
    }
    stop(): void { if (this.on) { this.on = false; this.tell({ type: 'stop' }); } }
    dispose(): void { this.stop(); }
  },
}));

import { ChordProgressionBar } from '../../components/ChordProgressionBar';
import { CommandBus } from '../bus';
import { createCoreCommands } from '../core-commands';
import { CursorStore } from '../cursor';
import { Navigator } from '../navigation';
import { createInstantPerformer, createNarratedPerformer } from '../performers';
import { CommandRegistry, TargetRegistry } from '../registry';

const opened: string[] = [];
function commands(): CommandBus {
  const targets = new TargetRegistry(), registry = new CommandRegistry();
  targets.set('compose', { currentSceneId: () => 'verse', selectScene: async () => undefined, createScene: async () => undefined, isPanelOpen: id => opened.includes(id), openPanel: id => { opened.push(id); }, closePanel: () => undefined, expandedSections: () => opened });
  registry.registerAll(createCoreCommands());
  const sleep = (ms: number) => new Promise<void>(done => { setTimeout(done, ms); });
  return new CommandBus({
    registry, targets, doc: document, now: () => Date.now(),
    navigator: new Navigator({ targets, doc: document, sleep, now: () => Date.now(), emitReveal: () => undefined, focusTrack: () => undefined }),
    performers: { instant: createInstantPerformer(), narrated: createNarratedPerformer(new CursorStore(), { sleep }) },
  });
}
const bars = (chords: string[]) => (
  <div id="accordion-content-chords">
    <ChordProgressionBar bars={2} tempo={120} progression={{ key: { tonic: 'C', mode: 'major' }, chords: chords.flatMap(chord => Array(4).fill(chord)), locked: false } as never} onRefreshKey={() => undefined} onRefreshChords={() => undefined} />
  </div>
);
/** As in the app, where the page draws between two looks of the command. */
const press = async (bus: CommandBus, args: Record<string, unknown>) => {
  const react = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  react.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    return (await bus.dispatch('ui.chords.preview', args, { source: 'agent', performance: 'instant' })).outcome;
  } finally {
    react.IS_REACT_ACT_ENVIRONMENT = true;
  }
};

beforeEach(() => { mockHeard.length = opened.length = 0; mockError = null; });

test('plays the chords on screen, stops them, and does not press twice', async () => {
  const { getByTestId } = render(bars(['C', 'G']));
  const bus = commands(), button = getByTestId('chord-preview-button');
  expect(await press(bus, { playing: true })).toMatchObject({ ok: true, changed: true });
  expect(opened).toEqual(['chords']);
  expect(mockHeard).toEqual([['C', 'G']]);
  expect(button.textContent).toBe('Stop');
  expect(await press(bus, { playing: true })).toMatchObject({ ok: true, changed: false });
  expect(mockHeard).toHaveLength(1);
  expect(await press(bus, {})).toMatchObject({ ok: true, changed: true });
  expect(button.textContent).toBe('Preview');
});

test('says why when they cannot be played', async () => {
  const bus = commands();
  const { rerender } = render(bars([]));
  expect(await press(bus, { playing: true })).toMatchObject({ ok: false, error: 'The scene has no chords to play' });
  mockError = 'no piano';
  rerender(bars(['C', 'G']));
  expect(await press(bus, { playing: true })).toMatchObject({ ok: false, error: 'no piano' });
  expect(mockHeard).toEqual([]);
});
