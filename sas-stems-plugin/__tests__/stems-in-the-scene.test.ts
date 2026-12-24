/** The whole Stems panel on a small studio: a texture is made, trimmed, moved and split, and all of it is kept. */
import type { ComponentType } from 'react';
import { GeneratorStudio } from '../../sas-plugin-sdk/test-support/generator-studio';
import { canBeStopped } from '../../sas-plugin-sdk/test-support/can-be-stopped';
import Plugin from '../index';

const Panel = new Plugin().getUIComponent() as ComponentType<never>;
const cues = { sample_rate: 48000, beats: [0, 24000, 48000, 72000], downbeats: [0], bpm: 120 };

class StemStudio extends GeneratorStudio {
  /** What the app keeps for each track: its cue points, its raw file, its trim, its offset. */
  kept: Record<string, Record<string, unknown>> = {};
  home: Record<string, string> = {};
  /** Lets a split come to its end. */
  splitDone: (() => void) | null = null;
  slow = false;

  constructor() {
    super(() => ({}));
    const keep = (what: string) => async (id: string, value: unknown) => { (this.kept[id] ??= {})[what] = value; };
    const kept = (what: string, none: unknown = null) => async (id: string) => this.kept[id]?.[what] ?? none;
    const make = (name: string, scene = this.scene): { id: string; dbId: string; name: string } => {
      const made = this.put(name);
      this.home[made.id] = scene;
      return made;
    };
    const sound = (id: string): void => { this.tracks.find((t) => t.id === id)!.notes = [{ pitch: 60, startBeat: 0, durationBeats: 1 }]; };
    this.give({
      createTrack: async ({ name }: { name: string }) => make(name),
      getPluginTracks: async () => this.tracks.filter((t) => this.home[t.id] === this.scene).map(({ id, dbId, name }) => ({ id, dbId, name })),
      getAllSceneData: async (scene: string) => Object.fromEntries(Object.entries(this.data).filter(([key]) => key.startsWith(`${scene}/`)).map(([key, v]) => [key.slice(scene.length + 1), v])),
      setSceneData: async (scene: string, key: string, value: unknown) => { this.data[`${scene}/${key}`] = value; },
      deleteSceneData: async (scene: string, key: string) => { delete this.data[`${scene}/${key}`]; },
      setTrackVolume: async () => undefined,
      setTrackPan: async () => undefined,
      isStemSplitterAvailable: async () => true,
      generateAudioTexture: async ({ prompt }: { prompt: string }) => {
        this.asked.push(prompt);
        return { filePath: '/t.wav', durationSeconds: 2, cuePoints: cues, rawFilePath: '/raw.wav', rawCuePoints: cues, inputStartSample: 24000 };
      },
      writeAudioClip: async (id: string) => sound(id),
      setCuePoints: keep('cues'), getCuePoints: kept('cues'),
      setAudioOffsetSamples: keep('offset'), getAudioOffsetSamples: kept('offset', 0),
      setRawAudioFilePath: keep('raw'), getRawAudioFilePath: kept('raw'),
      setRawCuePoints: keep('rawCues'), getRawCuePoints: kept('rawCues'),
      setTrimWindow: keep('trim'), getTrimWindow: kept('trim'),
      splitStems: async (id: string) => {
        const scene = this.scene;
        if (this.slow) await new Promise<void>((done) => { this.splitDone = done; });
        const stems = ['vocals', 'drums'].map((stemType) => {
          const track = make(`audio (${stemType})`, scene);
          sound(track.id);
          this.tracks.find((t) => t.id === track.id)!.muted = true;
          this.kept[track.id] = { cues: this.kept[id].cues };
          return { stemType, track };
        });
        this.tracks.find((t) => t.id === id)!.muted = true;
        return { stems };
      },
    });
  }

  words(): string[] {
    return this.all('[data-testid="audio-description-input"]').map((e) => (e as HTMLInputElement).value);
  }

  /** How many rows show the offset under the track. */
  offsets(): number {
    return this.all('[data-testid="offset-scrubber"]').length;
  }

  async texture(words: string): Promise<void> {
    await this.press(this.header('add-audio-track-button'));
    await this.enter(this.all('[data-testid="audio-description-input"]').pop()!, words);
    await this.press(this.all('[data-testid="audio-generate-button"]').pop()!);
  }
}

let studio: StemStudio;
beforeEach(async () => {
  for (const level of ['warn', 'error', 'log'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  studio = new StemStudio();
  await studio.open(Panel);
});
afterEach(async () => {
  await studio.close();
  jest.restoreAllMocks();
});

it('makes a texture from the words: it is muted at first, can be moved in time, and is the same after reopening', async () => {
  await studio.texture('rain on glass');
  expect([studio.asked, studio.heard(), studio.offsets()]).toEqual([['rain on glass'], [], 1]);
  await studio.press('audio-mute-button');
  expect(studio.heard()).toHaveLength(1);
  await studio.wordsSaved();
  await studio.close();
  await studio.open(Panel);
  expect([studio.words(), studio.offsets(), (studio.at('trim-edit-button') as HTMLButtonElement).disabled]).toEqual([['rain on glass'], 1, false]);
});

it('words typed just before the panel closes are there when it opens again', async () => {
  await studio.press(studio.header('add-audio-track-button'));
  await studio.enter('audio-description-input', 'slow waves');
  await studio.close();
  await studio.open(Panel);
  expect(studio.words()).toEqual(['slow waves']);
});

it('split stems can be moved in time like the texture they came from, and say what they are after reopening', async () => {
  await studio.texture('choir');
  await studio.press('audio-stems-button');
  const said = ['choir', 'vocals stem', 'drums stem'];
  expect([studio.words(), studio.offsets(), studio.heard()]).toEqual([said, 3, []]);
  await studio.wordsSaved();
  await studio.close();
  await studio.open(Panel);
  expect([studio.words(), studio.offsets()]).toEqual([said, 3]);
});

it('stems that are ready after another scene was opened are not shown there, but in the scene they came from', async () => {
  await studio.texture('choir');
  await studio.wordsSaved();
  studio.slow = true;
  await studio.press('audio-stems-button');
  studio.scene = 'chorus';
  await studio.sceneChanged(Panel);
  studio.splitDone!();
  await studio.settle();
  expect(studio.words()).toEqual([]);
  studio.scene = 'verse';
  await studio.sceneChanged(Panel);
  expect(studio.words()).toEqual(['choir', 'vocals stem', 'drums stem']);
});

it('a texture that cannot be made, or split, says why and can be tried again', async () => {
  studio.refuse.add('generateAudioTexture').add('splitStems');
  await studio.texture('choir');
  expect([studio.toasts.pop(), studio.text()]).toEqual(['Generation failed: generateAudioTexture refused', expect.not.stringContaining('GENERATING')]);
  studio.refuse.delete('generateAudioTexture');
  await studio.press('audio-generate-button');
  await studio.press('audio-stems-button');
  expect([studio.toasts.pop(), studio.text()]).toEqual(['Stem split failed: splitStems refused', expect.not.stringContaining('SPLITTING')]);
});

it('mute and solo go back when the engine refuses, and a deleted track takes its words with it', async () => {
  await studio.texture('choir');
  await studio.wordsSaved();
  expect(Object.values(studio.data)).toEqual(['choir']);
  await studio.enter('audio-description-input', 'choir, low');
  const button = (what: string): HTMLElement => studio.at(`audio-${what}-button`);
  await studio.press(button('mute'));
  studio.refuse.add('setTrackMute').add('setTrackSolo');
  await studio.press(button('mute'));
  await studio.press(button('solo'));
  expect([button('mute').title, button('solo').title]).toEqual(['Mute track', 'Solo track']);
  await studio.press(studio.all('button').find((b) => /delete/i.test(b.dataset.testid ?? ''))!);
  await studio.press(studio.all('button').filter((b) => b.textContent?.trim() === 'Delete').pop()!);
  await studio.wordsSaved();
  expect([studio.tracks, studio.data]).toEqual([[], {}]);
});

describe('while a texture is made', () => canBeStopped({ studio: () => studio, generate: () => studio.texture('rain'), button: 'audio-generate-button' }));
