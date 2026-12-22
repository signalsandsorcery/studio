/**
 * One press of a fade or crossfade slider is one Undo step in every panel that has them. A panel writes such a change
 * a moment later and through several host methods (a volume curve per track, then the saved position), so all of them
 * have to go through the host's one-step view, taken when the value changed and not when it is written.
 * The real panels, from their packages, over the scriptable host.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { DrumGeneratorPlugin } from '@signalsandsorcery/drum-generator';
import { InstrumentGeneratorPlugin } from '@signalsandsorcery/instrument-generator';
import { SynthGeneratorPlugin } from '@signalsandsorcery/synth-generator';
import type { PluginUIProps } from '@signalsandsorcery/plugin-sdk';
import { createMockPluginHost } from './helpers/mock-plugin-host';

const SCENE = 'scene-1';
const source = { sourceTrackDbId: 'x', sourceSceneId: 'y', sourceName: 'Lead', soundLabel: 'Keys', sliderPos: 0.5 };
const FADE = { 'track:db-1:fade': { ...source, direction: 'out', gesture: 'volume' } };
const CROSSFADE = {
  'track:db-1:crossfade': { ...source, groupId: 'pair', slot: 'origin', partnerDbId: 'db-2' },
  'track:db-2:crossfade': { ...source, groupId: 'pair', slot: 'target', partnerDbId: 'db-1' },
};

/** A host whose writes are listed with the step they went through: `none`, or the number of the one-step view. */
function steppedHost(sceneData: Record<string, unknown>, withSteps = true) {
  const { host } = createMockPluginHost({ handles: [{ id: 'eng-1', dbId: 'db-1', name: 'One', role: 'lead' }, { id: 'eng-2', dbId: 'db-2', name: 'Two', role: 'lead' }], sceneData });
  const writes: string[] = [];
  const through = (step: string) => ({
    setTrackVolumeAutomation: async (id: string) => { writes.push(`${step} curve ${id}`); },
    setSceneData: async (_scene: string, key: string, value: { sliderPos: number }) => { writes.push(`${step} ${key} ${value.sliderPos}`); },
  });
  let views = 0;
  const packs = { isSamplePackCurrent: async () => true, getSamplePackRoot: async () => '/packs', getUserSampleRoots: async () => [], getSamplePackInfo: async () => null, listAudioFiles: async () => [], onSamplePackProgress: () => () => undefined, scanInstrumentLibrary: async () => ({ instruments: [] }) };
  const base = { ...host, ...packs, ...through('none') };
  return { writes, host: withSteps ? { ...base, asOneUndoStep: () => ({ ...base, ...through(`step ${++views}`) }) } : base };
}

const flush = async (ms = 0): Promise<void> => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

async function mount(Panel: React.ComponentType<PluginUIProps>, host: unknown): Promise<void> {
  render(<Panel {...({
    host, activeSceneId: SCENE, isAuthenticated: true, isConnected: true, isExpanded: true,
    onHeaderContent: () => undefined, onOpenContract: () => undefined, onExpandSelf: () => undefined, onLoading: () => undefined,
    sceneContext: { hasContract: true, sceneType: 'normal' },
  } as unknown as PluginUIProps)} />);
  await flush(1000);
}

describe.each([
  ['synth', new SynthGeneratorPlugin().getUIComponent()],
  ['drums', new DrumGeneratorPlugin().getUIComponent()],
  ['instrument', new InstrumentGeneratorPlugin().getUIComponent()],
] as Array<[string, React.ComponentType<PluginUIProps>]>)('the %s panel', (_name, Panel) => {
  beforeEach(() => {
    jest.useFakeTimers();
    for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it.each([
    ['fade', 'fade-slider', FADE, ['curve eng-1', 'track:db-1:fade 0.9']],
    ['crossfade', 'crossfade-slider', CROSSFADE, ['curve eng-1', 'curve eng-2', 'track:db-1:crossfade 0.9', 'track:db-2:crossfade 0.9']],
  ])('writes all of a %s change through the step taken when it changed', async (_slider, testId, data, expected) => {
    const { host, writes } = steppedHost(data);
    await mount(Panel, host);
    writes.length = 0;
    fireEvent.change(screen.getByTestId(testId), { target: { value: '0.7' } });
    fireEvent.change(screen.getByTestId(testId), { target: { value: '0.9' } });
    await flush(1000);
    expect(writes).toEqual(expected.map((w) => `step 2 ${w}`));
  });

  it('still writes on a host without steps', async () => {
    const { host, writes } = steppedHost(FADE, false);
    await mount(Panel, host);
    writes.length = 0;
    fireEvent.change(screen.getByTestId('fade-slider'), { target: { value: '0.9' } });
    await flush(1000);
    expect(writes).toEqual(['none curve eng-1', 'none track:db-1:fade 0.9']);
  });
});
