/**
 * @jest-environment jsdom
 *
 * S-390: the two performers run the SAME handler, so `instant` and `narrated` reach the same end state. Driven on
 * the REAL SDK TrackRow (the panels' markup: data-track-db-id, the volume range, sdk-mute-button, sdk-prompt-input,
 * sdk-generate-button) so a markup change fails here. Narrated timing: 200–600 ms per step, the fader animates
 * over 300 ms, typing is 30 ms per character, Create parks the cursor until generating clears.
 */
import React, { useState } from 'react';
import { act, render } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { TrackRow } from '../../../../../sas-plugin-sdk/src/components/TrackRow';
import type { UiPerformance } from '../../../shared/ui-commands/catalogue';
import { CommandBus } from '../bus';
import { createCoreCommands, FADER_ANIMATION_MS, TYPE_MS_PER_CHAR } from '../core-commands';
import { CursorStore } from '../cursor';
import { Navigator } from '../navigation';
import { createInstantPerformer, createNarratedPerformer, glideMsFor, NARRATED_STEP_MAX_MS, NARRATED_STEP_MIN_MS } from '../performers';
import { CommandRegistry, TargetRegistry } from '../registry';
import type { CommandReport, ComposeTarget } from '../types';

interface RowState {
  muted: boolean;
  volume: number;
  prompt: string;
  generating: boolean;
  generated: number;
  volumeCalls: number[];
}

let observed: RowState;

const Harness: React.FC = () => {
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(0.5);
  const [prompt, setPrompt] = useState('');
  const [generating, setGenerating] = useState(false);
  const [generated, setGenerated] = useState(0);
  observed = { ...observed, muted, volume, prompt, generating, generated };
  return (
    <div id="accordion-content-panel-a" data-testid="accordion-content-panel-a">
      <TrackRow
        track={{ id: 'eng-1', name: 'Bass', dbId: 'db-1', role: 'basses' }}
        prompt={prompt}
        runtimeState={{ muted, solo: false, volume, pan: 0 }}
        drawerOpen={false}
        drawerTab="fx"
        isAuthenticated={true}
        isGenerating={generating}
        hasMidi={false}
        onPromptChange={setPrompt}
        onGenerate={(): void => {
          setGenerating(true);
          setTimeout(() => {
            setGenerating(false);
            setGenerated((n: number) => n + 1);
          }, 1500);
        }}
        onMuteToggle={(): void => setMuted((m: boolean) => !m)}
        onSoloToggle={(): void => undefined}
        onVolumeChange={(v: number): void => {
          observed.volumeCalls.push(v);
          setVolume(v);
        }}
        onPanChange={(): void => undefined}
      />
    </div>
  );
};

/** S-665: a row whose Create fails (the panel's error shows on the row once generating ends), or succeeds and clears it. */
const FailingHarness: React.FC<{ fail: boolean; initialError?: string }> = ({ fail, initialError }) => {
  const [prompt, setPrompt] = useState('x');
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | undefined>(initialError);
  return (
    <div id="accordion-content-panel-a" data-testid="accordion-content-panel-a">
      <TrackRow
        track={{ id: 'eng-1', name: 'Bass', dbId: 'db-1', role: 'basses' }}
        prompt={prompt}
        runtimeState={{ muted: false, solo: false, volume: 0.5, pan: 0 }}
        drawerOpen={false}
        drawerTab="fx"
        isAuthenticated={true}
        isGenerating={generating}
        hasMidi={false}
        error={error}
        onPromptChange={setPrompt}
        onGenerate={(): void => {
          setError(undefined);
          setGenerating(true);
          setTimeout(() => {
            setGenerating(false);
            if (fail) setError('The model quota is used up');
          }, 1500);
        }}
        onMuteToggle={(): void => undefined}
        onSoloToggle={(): void => undefined}
        onVolumeChange={(): void => undefined}
        onPanChange={(): void => undefined}
      />
    </div>
  );
};

function compose(): ComposeTarget {
  return {
    currentSceneId: () => 'scene-1',
    selectScene: async () => undefined,
    createScene: async () => undefined,
    isPanelOpen: () => true,
    openPanel: () => undefined,
    closePanel: () => undefined,
    expandedSections: () => ['panel-a'],
  };
}

let cursor: CursorStore;
let glides: number[];

function makeBus(): CommandBus {
  const targets = new TargetRegistry();
  targets.set('compose', compose());
  const registry = new CommandRegistry();
  registry.registerAll(createCoreCommands());
  const sleep = (ms: number): Promise<void> => new Promise((r: () => void) => setTimeout(r, ms));
  cursor = new CursorStore();
  glides = [];
  cursor.subscribe((s) => {
    if (s.visible && s.glideMs > 0) glides.push(s.glideMs);
  });
  return new CommandBus({
    registry,
    targets,
    navigator: new Navigator({ targets, doc: document, sleep, now: () => Date.now(), emitReveal: () => undefined, focusTrack: () => undefined }),
    performers: { instant: createInstantPerformer(), narrated: createNarratedPerformer(cursor, { sleep }) },
    doc: document,
    now: () => Date.now(),
  });
}

/** Run a command to completion under fake timers. */
async function run(bus: CommandBus, id: string, args: Record<string, unknown>, performance: UiPerformance): Promise<CommandReport> {
  let report: CommandReport | null = null;
  const p = bus.dispatch(id, args, { source: 'agent', performance }).then((r: CommandReport) => {
    report = r;
  });
  for (let i = 0; i < 400 && report === null; i++) {
    await act(async () => {
      jest.advanceTimersByTime(50);
      await Promise.resolve();
    });
  }
  await act(async () => {
    jest.advanceTimersByTime(100);
    await p;
  });
  if (report === null) throw new Error(`${id} did not finish`);
  return report;
}

async function endState(performance: UiPerformance): Promise<{ state: RowState; reports: CommandReport[] }> {
  observed = { muted: false, volume: 0.5, prompt: '', generating: false, generated: 0, volumeCalls: [] };
  const view = render(<Harness />);
  const bus = makeBus();
  const reports: CommandReport[] = [];
  reports.push(await run(bus, 'ui.track.fader.set', { trackId: 'db-1', value: 0.8 }, performance));
  reports.push(await run(bus, 'ui.track.mute', { trackId: 'db-1', muted: true }, performance));
  reports.push(await run(bus, 'ui.track.mute', { trackId: 'db-1', muted: true }, performance)); // already muted: no click
  reports.push(await run(bus, 'ui.panel.prompt.type', { panelId: 'panel-a', trackId: 'db-1', text: 'deep sub' }, performance));
  reports.push(await run(bus, 'ui.panel.generate.click', { panelId: 'panel-a', trackId: 'db-1' }, performance));
  const state = { ...observed, volumeCalls: [...observed.volumeCalls] };
  view.unmount();
  return { state, reports };
}

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
  document.body.innerHTML = '';
});

describe('instant and narrated performers', () => {
  it('reach the same end state through the panel row\'s own handlers', async () => {
    const instant = await endState('instant');
    const narrated = await endState('narrated');
    const strip = (s: RowState): Omit<RowState, 'volumeCalls'> => ({ muted: s.muted, volume: s.volume, prompt: s.prompt, generating: s.generating, generated: s.generated });
    expect(strip(instant.state)).toEqual({ muted: true, volume: 0.8, prompt: 'deep sub', generating: false, generated: 1 });
    expect(strip(narrated.state)).toEqual(strip(instant.state));
    expect(instant.reports.map((r) => r.status)).toEqual(['performed', 'performed', 'performed', 'performed', 'performed']);
    expect(narrated.reports.map((r) => r.status)).toEqual(instant.reports.map((r) => r.status));
    // the second mute found the wanted state already: nothing clicked
    expect(instant.reports[2].outcome).toMatchObject({ ok: true, changed: false });
    // the fader's last committed value is the target either way
    expect(instant.state.volumeCalls[instant.state.volumeCalls.length - 1]).toBe(0.8);
    expect(narrated.state.volumeCalls[narrated.state.volumeCalls.length - 1]).toBe(0.8);
  });

  it('narrated: every glide is 200–600 ms; the fader takes its 300 ms; typing takes 30 ms per character', async () => {
    observed = { muted: false, volume: 0.5, prompt: '', generating: false, generated: 0, volumeCalls: [] };
    render(<Harness />);
    const bus = makeBus();
    const fader = await run(bus, 'ui.track.fader.set', { trackId: 'db-1', value: 0.2 }, 'narrated');
    expect(fader.durationMs).toBeGreaterThanOrEqual(FADER_ANIMATION_MS);
    const text = 'twelve chars';
    const typed = await run(bus, 'ui.panel.prompt.type', { panelId: 'panel-a', trackId: 'db-1', text }, 'narrated');
    expect(typed.durationMs).toBeGreaterThanOrEqual(text.length * TYPE_MS_PER_CHAR);
    expect(glides.length).toBeGreaterThan(0);
    for (const g of glides) {
      expect(g).toBeGreaterThanOrEqual(NARRATED_STEP_MIN_MS);
      expect(g).toBeLessThanOrEqual(NARRATED_STEP_MAX_MS);
    }
    expect(cursor.get().visible).toBe(false); // hidden once the command is done
  });

  it('instant takes no narrated time', async () => {
    observed = { muted: false, volume: 0.5, prompt: '', generating: false, generated: 0, volumeCalls: [] };
    render(<Harness />);
    const bus = makeBus();
    const prompt = 'a long prompt here '.repeat(20);
    const r = await run(bus, 'ui.panel.prompt.type', { panelId: 'panel-a', trackId: 'db-1', text: prompt }, 'instant');
    expect(r.durationMs).toBeLessThan(prompt.length * TYPE_MS_PER_CHAR);
    expect(observed.prompt).toBe(prompt);
  });

  it('glideMsFor stays within the band', () => {
    expect(glideMsFor(0, 0, 0, 0)).toBe(NARRATED_STEP_MIN_MS);
    expect(glideMsFor(0, 0, 5000, 5000)).toBe(NARRATED_STEP_MAX_MS);
    const mid = glideMsFor(0, 0, 300, 400);
    expect(mid).toBeGreaterThan(NARRATED_STEP_MIN_MS);
    expect(mid).toBeLessThan(NARRATED_STEP_MAX_MS);
  });

  it("S-665: Create reports the panel's actual result: a failed generation is `failed` with the row's error", async () => {
    for (const performance of ['instant', 'narrated'] as const) {
      const failed = render(<FailingHarness fail={true} />);
      const r = await run(makeBus(), 'ui.panel.generate.click', { panelId: 'panel-a', trackId: 'db-1' }, performance);
      expect(r.outcome).toEqual({ ok: false, code: 'failed', error: 'Create failed: The model quota is used up' });
      failed.unmount();
      // A Create that succeeds clears an earlier error: performed.
      const fixed = render(<FailingHarness fail={false} initialError="An earlier failure" />);
      const ok = await run(makeBus(), 'ui.panel.generate.click', { panelId: 'panel-a', trackId: 'db-1' }, performance);
      expect(ok.outcome).toMatchObject({ ok: true, changed: true });
      fixed.unmount();
    }
  });

  it('a row that is not on screen fails not_found under both performers', async () => {
    const bus = makeBus();
    const a = await run(bus, 'ui.track.mute', { trackId: 'nope' }, 'instant');
    const b = await run(bus, 'ui.track.mute', { trackId: 'nope' }, 'narrated');
    expect(a.outcome).toMatchObject({ ok: false, code: 'not_found' });
    expect(b.outcome).toEqual(a.outcome);
  });
});
