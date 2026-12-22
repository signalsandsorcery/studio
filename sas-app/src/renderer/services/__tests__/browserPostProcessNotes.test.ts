/** A generated part on Web is quantized, freed of overlaps and kept in the scene's key, and is saved that way. */
import { RendererPluginHost } from '../renderer-plugin-host';
import { loadBrowserShim } from './loadBrowserShim';

interface Api {
  projectBinding: {
    saveSceneChordProgression(p: { sceneId: string; chordProgression: { key: { tonic: string; mode: string }; chords: unknown[] } }): Promise<{ success: boolean }>;
  };
}
const SYNTH = '@signalsandsorcery/synth-generator';
const note = (pitch: number, startBeat: number, durationBeats: number) => ({ pitch, startBeat, durationBeats, velocity: 90 });

describe('a generated part on Web', () => {
  let host: RendererPluginHost;
  beforeEach(async () => {
    const api = loadBrowserShim<Api>();
    const key = { tonic: 'E', mode: 'major' };
    expect(await api.projectBinding.saveSceneChordProgression({ sceneId: 'scene-1', chordProgression: { key, chords: [] } })).toMatchObject({ success: true });
    host = new RendererPluginHost(SYNTH);
    host._setActiveSceneId('scene-1');
  });

  it('is saved on the grid and without overlaps', async () => {
    const track = await host.createTrack({ name: 'Lead' });
    const notes = await host.postProcessMidi([note(64, 0.06, 1.5), note(64, 1.05, 0.5)], { quantize: true, quantizeStrength: 100, removeOverlaps: true });
    await host.writeMidiClip(track.id, { startTime: 0, endTime: 8, tempo: 120, notes });
    const saved = (await host.readMidiNotes(track.id)).clips[0].notes;
    expect(saved.map((n) => n.startBeat)).toEqual([0, 1]);
    expect(saved[0].startBeat + saved[0].durationBeats).toBeLessThanOrEqual(1);
  });

  it('is kept in the key of the scene, not in C major', async () => {
    const pitches = async (enforceScale: boolean) =>
      (await host.postProcessMidi([note(68, 0, 1), note(65, 1, 1)], { quantize: false, enforceScale })).map((n) => n.pitch);
    expect(await pitches(false)).toEqual([68, 65]);
    const [gSharp, f] = await pitches(true);
    expect(gSharp).toBe(68); // In E major; C major would move it.
    expect([64, 66]).toContain(f); // Not in E major.
  });
});
