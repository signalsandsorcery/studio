import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it, expect } from '@jest/globals';
import { BrowserPluginStateStore } from '../browserPluginState';

const CANONICAL_PLUGIN_IDS = [
  '@signalsandsorcery/drum-generator',
  '@signalsandsorcery/instrument-generator',
  '@signalsandsorcery/synth-generator',
  '@signalsandsorcery/bass-generator',
  '@signalsandsorcery/pad-generator',
  '@signalsandsorcery/loops',
  '@signalsandsorcery/ensemble-generator',
  '@signalsandsorcery/arp-generator',
  '@signalsandsorcery/stems',
] as const;

describe('BrowserPluginStateStore canonical pluginId round-trips', () => {
  it.each(CANONICAL_PLUGIN_IDS)(
    'round-trips createTrack -> getPluginTracks -> removeTrack for %s',
    (pluginId) => {
      const store = new BrowserPluginStateStore();
      const created = store.invoke(
        pluginId,
        'createTrack',
        [{ name: `${pluginId}-track` }],
        'scene-1',
      );
      expect(created.handled).toBe(true);
      const track = created.result as { id: string; pluginId: string; sceneId: string };
      expect(track.id).toBeTruthy();
      expect(track.pluginId).toBe(pluginId);
      expect(track.sceneId).toBe('scene-1');

      const listed = store.invoke(pluginId, 'getPluginTracks', [], 'scene-1');
      expect(listed.handled).toBe(true);
      expect((listed.result as Array<{ id: string }>).map((t) => t.id)).toEqual([track.id]);

      const removed = store.invoke(pluginId, 'removeTrack', [track.id], 'scene-1');
      expect(removed.handled).toBe(true);
      expect(store.invoke(pluginId, 'getPluginTracks', [], 'scene-1').result).toEqual([]);
    },
  );

  it('isolates canonical @signalsandsorcery/drum-generator from unaliased short/legacy keys like "drums"', () => {
    const store = new BrowserPluginStateStore();
    store.invoke('@signalsandsorcery/drum-generator', 'createTrack', [{ name: 'Kick' }], 'scene-1');

    expect(
      (store.invoke('@signalsandsorcery/drum-generator', 'getPluginTracks', [], 'scene-1').result as unknown[]).length,
    ).toBe(1);
    expect(store.invoke('drums', 'getPluginTracks', [], 'scene-1').result).toEqual([]);
    expect(store.invoke('sas-drum-plugin', 'getPluginTracks', [], 'scene-1').result).toEqual([]);
  });

  it('matches RendererPluginHost instantiations in LoopWorkstation.tsx', () => {
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'components', 'LoopWorkstation.tsx'),
      'utf-8',
    );
    for (const pluginId of CANONICAL_PLUGIN_IDS) {
      expect(src).toContain(`new RendererPluginHost('${pluginId}')`);
    }
  });
});
