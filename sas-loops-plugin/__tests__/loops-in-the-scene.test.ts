/** The whole Loops panel on a small studio: the loops of a scene, and the fades that lead from one scene to the next. */
import type { ComponentType } from 'react';
import { GeneratorStudio } from '../../sas-plugin-sdk/test-support/generator-studio';
import Plugin from '../index';

interface Sample { id: string; filename: string; filePath: string; bpm: number; effect?: Record<string, unknown> }
type Curve = Array<{ time: number; db: number }>;

const Panel = new Plugin().getUIComponent() as ComponentType<never>;

class LoopStudio extends GeneratorStudio {
  meter = '4/4';
  samples: Sample[] = [{ id: 's-bass', filename: 'bass.wav', filePath: '/bass.wav', bpm: 120 }, { id: 's-pad', filename: 'pad.wav', filePath: '/pad.wav', bpm: 120 }];
  /** Which sample a loop's track plays. */
  plays: Record<string, string> = {};
  curves: Record<string, Curve> = {};
  levels: Record<string, { volume: number; pan: number }> = {};
  loop!: { add(sample: string): string };

  constructor() {
    super(() => ({}));
    const sample = (id: string): Sample => this.samples.find((s) => s.id === id)!;
    const made = (from: string, more: Partial<Sample>): Sample => {
      const s = { ...sample(from), ...more, id: `s-${this.samples.length}` };
      this.samples.push(s);
      return s;
    };
    const place = (id: string): { id: string; dbId: string; name: string } => {
      const handle = this.put(sample(id).filename);
      this.plays[handle.id] = id;
      this.levels[handle.id] = { volume: 0.75, pan: 0 };
      this.tracks.find((t) => t.id === handle.id)!.notes = [{ pitch: 60, startBeat: 0, durationBeats: 1 }];
      return handle;
    };
    this.loop = { add: (id) => place(id).id };
    const sources: Record<string, string> = { 'verse-bass': 's-bass', 'chorus-pad': 's-pad' };
    this.give({
      getMusicalContext: async () => ({ bpm: this.bpm, bars: this.bars, timeSignature: this.meter, chordProgression: [] }),
      getPluginSampleTracks: async () => this.tracks.map((t) => ({
        track: { id: t.id, dbId: t.dbId, name: t.name }, sample: sample(this.plays[t.id]), ...this.levels[t.id],
      })),
      getTrackInfo: async (id: string) => {
        const t = this.tracks.find((one) => one.id === id)!;
        return { id, name: t.name, muted: t.muted, soloed: t.solo, ...this.levels[id] };
      },
      getSamples: async () => this.samples,
      createSampleTrack: async (id: string) => place(id),
      deleteSampleTrack: async (id: string) => { this.tracks = this.tracks.filter((t) => t.id !== id); },
      fitSampleToScene: async (id: string) => sample(id),
      renderSampleEffect: async (id: string, effect: Record<string, unknown>) => made(id, { effect }),
      listSceneFamilyTracks: async (scene: string) => Object.keys(sources).filter((s) => s.startsWith(scene)).map((dbId) => ({ dbId, name: dbId })),
      getSampleTrackInfo: async (dbId: string) => (sources[dbId] ? { sampleId: sources[dbId], fileName: sample(sources[dbId]).filename } : null),
      stopPreview: async () => undefined,
      getSceneName: async (scene: string) => scene,
      setTrackVolumeAutomation: async (id: string, curve: Curve) => { this.curves[id] = curve; },
      setTrackVolume: async (id: string, volume: number) => { this.levels[id].volume = volume; },
      setTrackPan: async (id: string, pan: number) => { this.levels[id].pan = pan; },
    });
  }

  between(): void {
    this.context = { sceneType: 'transition', transitionFromSceneId: 'verse', transitionToSceneId: 'chorus' };
  }

  /** The page the header's button ⇄ opens. */
  async designer(): Promise<void> {
    await this.press(this.header('loops-view-toggle'));
  }

  names(): string[] {
    return this.tracks.map((t) => t.name);
  }

  /** The level of a track at the start and at the end of the scene, as the engine would play its curve. */
  ends(n: number): [number, number] {
    const curve = this.curves[this.tracks[n].id];
    const seconds = (this.bars * Number(this.meter.split('/')[0]) * 60) / this.bpm;
    const last = curve.filter((p) => p.time <= seconds + 0.001).pop()!;
    return [curve[0].db, last.db];
  }
}

let studio: LoopStudio;
beforeEach(() => {
  for (const level of ['warn', 'error', 'log'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  studio = new LoopStudio();
});
afterEach(async () => {
  await studio.close();
  jest.restoreAllMocks();
});

const rows = (): string[] => studio.all('[data-testid="sdk-track-row-wrapper"]').map((r) => r.textContent ?? '');
const confirm = (): HTMLElement => studio.all('button').filter((b) => b.textContent?.trim() === 'Delete').pop()!;

it('mutes, solos and deletes a loop; a button goes back when the engine refuses', async () => {
  studio.loop.add('s-bass');
  studio.loop.add('s-pad');
  await studio.open(Panel);
  expect(rows()).toHaveLength(2);
  const button = (what: string, row = 0): HTMLElement => studio.all(`[data-testid="sdk-${what}-button"]`)[row];
  await studio.press(button('mute'));
  expect([studio.heard(), button('mute').title]).toEqual([['pad.wav'], 'Unmute track']);
  await studio.press(button('mute'));
  await studio.press(button('solo'));
  expect([studio.heard(), button('solo').title]).toEqual([['bass.wav'], 'Unsolo track']);
  studio.refuse.add('setTrackSolo').add('setTrackMute').add('deleteSampleTrack');
  await studio.press(button('solo'));
  await studio.press(button('mute'));
  expect([button('solo').title, button('mute').title]).toEqual(['Unsolo track', 'Mute track']);
  await studio.press(button('delete'));
  await studio.press(confirm());
  expect([rows().length, studio.toasts]).toEqual([2, ['Failed to delete track: deleteSampleTrack refused']]);
  studio.refuse.clear();
  await studio.press(button('delete'));
  await studio.press(confirm());
  expect([rows().length, studio.names()]).toEqual([1, ['pad.wav']]);
});

describe('between two scenes', () => {
  beforeEach(async () => {
    studio.between();
    await studio.open(Panel);
    await studio.designer();
  });
  const id = (what: string): string => `loops-transition-designer-${what}`;

  it.each(['4/4', '3/4'])('a crossfade in %s: the first loop goes to silence and the second comes from it, by the end of the scene', async (meter) => {
    studio.meter = meter;
    await studio.press(id('create-0'));
    expect(studio.names()).toEqual(['bass.wav', 'pad.wav']);
    const [out, into] = [studio.ends(0), studio.ends(1)];
    expect(out[0]).toBeCloseTo(0, 1);
    expect(out[1]).toBeLessThan(-40);
    expect(into[0]).toBeLessThan(-40);
    expect(into[1]).toBeCloseTo(0, 1);
    await studio.designer();
    expect(studio.all('[data-testid="crossfade-track-row"]')).toHaveLength(1);
  });

  it('its two loops are muted and deleted together, and it is there again after the panel was closed', async () => {
    await studio.press(id('create-0'));
    await studio.close();
    await studio.open(Panel);
    const mute = (): HTMLElement => studio.all('[data-testid="sdk-mute-button"]')[0];
    await studio.press(mute());
    expect(studio.heard()).toEqual([]);
    studio.refuse.add('setTrackMute');
    await studio.press(mute());
    expect(mute().title).toBe('Unmute track');
    studio.refuse.clear();
    await studio.press(mute());
    await studio.press(studio.all('[data-testid="sdk-solo-button"]')[1]);
    expect(studio.tracks.map((t) => t.solo)).toEqual([true, true]);
    await studio.press('crossfade-delete-button');
    await studio.press(confirm());
    expect([studio.names(), studio.data]).toEqual([[], expect.not.objectContaining({ 'track:db-1:crossfade': expect.anything() })]);
    expect(studio.all('[data-testid="crossfade-track-row"]')).toHaveLength(0);
  });

  it('a crossfade that cannot be made says why and leaves nothing behind', async () => {
    studio.refuse.add('setTrackVolumeAutomation');
    await studio.press(id('create-0'));
    expect([studio.names(), studio.at(id('row-error-0')).textContent]).toEqual([[], expect.stringContaining('refused')]);
  });

  describe('one loop alone', () => {
    beforeEach(async () => {
      const gap = studio.all('button').find((b) => b.dataset.testid === id('target-insert-gap-0'))!;
      await studio.press(gap);
    });

    it('fades out, or in, to the end of the scene, and can be taken away', async () => {
      await studio.press(id('create-all'));
      const by = Object.fromEntries(studio.tracks.map((t, n) => [t.name, studio.ends(n)]));
      expect(by['bass.wav'][1]).toBeLessThan(-40);
      expect(by['pad.wav'][0]).toBeLessThan(-40);
      expect(by['pad.wav'][1]).toBeCloseTo(0, 1);
      await studio.designer();
      expect(studio.all('[data-testid="fade-direction-badge"]')).toHaveLength(2);
      await studio.press(studio.all('[data-testid="fade-delete-button"]')[0]);
      await studio.press(confirm());
      expect([studio.tracks.length, studio.all('[data-testid="fade-track-row"]').length]).toEqual([1, 1]);
    });

    it.each(['stutter', 'chopped', 'delay', 'filter', 'tape-stop'])('%s: the loop is replaced by its own changed copy, which fades out', async (effect) => {
      await studio.enter(id('effect-0'), effect);
      await studio.press(id('create-0'));
      const copy = studio.samples.find((s) => s.id === studio.plays[studio.tracks[0].id])!;
      expect(copy.effect).toMatchObject({ effect, bars: 4, bpm: 120, ...(effect === 'filter' ? { startHz: 20, endHz: 2400 } : {}), ...(effect === 'tape-stop' ? { tapeDirection: 'stop' } : {}) });
      expect(studio.ends(0)[1]).toBeLessThan(-40);
      expect(studio.toasts.join()).toContain(`${effect} out created`);
    });
  });
});
