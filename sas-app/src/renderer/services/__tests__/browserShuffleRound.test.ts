/** Shuffle on Web goes round: when every sound was tried it begins again, in each panel's own words for "used up". */
import { expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getWebSynthPresets } from '../../../shared/audio/webSynthPresets';
import { BrowserPluginStateStore } from '../browserPluginState';

const PANELS = {
  'synth-generator': 'sas-synth-plugin/SynthGeneratorPanel.tsx', 'bass-generator': 'sas-bass-plugin/BassGeneratorPanel.tsx',
  'pad-generator': 'sas-pad-plugin/PadGeneratorPanel.tsx', 'arp-generator': 'sas-arpeggiator-plugin/ArpGeneratorPanel.tsx',
  'ensemble-generator': 'sas-ensemble-plugin/EnsembleGeneratorPanel.tsx',
};

it.each(Object.entries(PANELS))('%s knows that every sound was tried', (name, file) => {
  const plugin = `@signalsandsorcery/${name}`;
  const store = new BrowserPluginStateStore();
  const invoke = (method: string, args: unknown[]) => store.invoke(plugin, method, args, 'scene-1') as { result: { id: string } };
  const { id } = invoke('createTrack', [{ name: 'Part', role: 'lead' }]).result;
  const tried = getWebSynthPresets().map((p) => p.name);
  let words = '';
  try { invoke('shufflePreset', [id, tried]); } catch (error) { words = (error as Error).message; }
  // The panel's own pattern, read from its source: these two must never drift apart again.
  const pattern = /isExhaustedError:[^/]*\/([^/]+)\/i\.test/.exec(readFileSync(resolve(__dirname, '../../../../..', file), 'utf8'));
  expect(words).toMatch(new RegExp(pattern![1], 'i'));
  expect(invoke('shufflePreset', [id, []]).result).toMatchObject({ presetName: expect.any(String) });
});
