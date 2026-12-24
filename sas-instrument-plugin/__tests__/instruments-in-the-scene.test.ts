/** The whole Instruments panel, as a musician uses it: parts and their sounds. */
import type { ComponentType } from 'react';
import { GeneratorStudio } from '../../sas-plugin-sdk/test-support/generator-studio';
import { canBeStopped } from '../../sas-plugin-sdk/test-support/can-be-stopped';
import Plugin from '../index';

jest.mock('../src/instrument-resolver', () => ({
  ...(jest.requireActual('../src/instrument-resolver') as object),
  loadLibraries: jest.fn(async () => {
    const one = (categoryId: string, instrumentId: string, displayName: string) =>
      ({ categoryId, categoryDisplay: categoryId, instrumentId, displayName, prompt: '', zones: [{ samplePath: `/lib/${instrumentId}.wav`, rootNote: 60, minNote: 0, maxNote: 127 }] });
    const lead = [one('lead', 'flute', 'Flute')];
    const keys = [one('keys', 'piano', 'Piano'), one('keys', 'organ', 'Organ')];
    return { categories: ['lead', 'keys'], byCategory: new Map([['lead', lead], ['keys', keys]]), all: [...lead, ...keys] };
  }),
}));

const Panel = new Plugin().getUIComponent() as ComponentType<never>;
const note = (pitch: number) => ({ pitch, startBeat: 0, durationBeats: 1, velocity: 100 });

class Instruments extends GeneratorStudio {
  answers: unknown[] = [];

  constructor() {
    super(() => ({}));
    this.give({
      isSamplePackCurrent: async () => true,
      getSamplePackRoot: async () => '/lib',
      getSamplePackInstalledVersion: async () => '1',
      setTrackInstrumentSampler: async (id: string, sound: { name: string }) => { this.tracks.find((t) => t.id === id)!.sound = sound.name; },
      postProcessMidi: async (notes: unknown) => notes,
      generateWithLLM: async () => {
        const next = this.answers.shift();
        if (!next) throw new Error('the model is away');
        return { content: JSON.stringify(next) };
      },
    });
  }

  part(category: string): void {
    const { id, dbId } = this.put('Part');
    this.tracks.find((t) => t.id === id)!.role = category;
    this.data[`track:${dbId}:category`] = category;
    this.data[`track:${dbId}:prompt`] = 'a melody';
  }

  async generate(): Promise<void> {
    await this.press(this.all('[data-testid="sdk-generate-button"]')[0]);
    const sure = this.all('[data-testid="track-regenerate-confirm-confirm"]');
    if (sure.length > 0) await this.press(sure[0]); // there are notes to lose
    await this.wait(20);
  }

  async shuffle(): Promise<void> {
    await this.press(this.all('[data-testid="sdk-shuffle-button"]')[0]);
  }
}

let studio: Instruments;
beforeEach(async () => {
  for (const level of ['warn', 'error', 'log'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  studio = new Instruments();
  studio.part('keys');
  await studio.open(Panel);
});
afterEach(async () => {
  await studio.close();
  jest.restoreAllMocks();
});

it('a part gets its notes as they are, its kind of instrument and a sound, all there after reopening', async () => {
  studio.answers = [{ category: 'lead', notes: [note(64), note(67)] }];
  await studio.generate();
  expect(studio.tracks[0]).toMatchObject({ role: 'lead', sound: 'Flute', notes: [{ pitch: 64 }, { pitch: 67 }] });
  expect(studio.data['track:db-1:category']).toBe('lead');
  await studio.open(Panel);
  studio.answers = [{ category: 'no such kind', notes: [note(50)] }];
  await studio.generate();
  expect(studio.tracks[0]).toMatchObject({ role: 'lead', notes: [{ pitch: 50 }] });
});

it('a sound that cannot be loaded is said, and is not in the list of sounds that were heard', async () => {
  studio.refuse.add('setTrackInstrumentSampler');
  studio.answers = [{ category: 'lead', notes: [note(64)] }];
  await studio.generate();
  expect(studio.toasts.join()).toContain('setTrackInstrumentSampler refused');
  expect(studio.toasts.join()).not.toContain('Generated');
  expect(JSON.stringify(studio.data['track:db-1:soundHistory'] ?? null)).not.toContain('Flute');
});

it('keeps its notes when the model has no answer', async () => {
  studio.answers = [{ category: 'keys', notes: [note(64)] }];
  await studio.generate();
  await studio.generate();
  expect(studio.tracks[0].notes).toHaveLength(1);
  expect(studio.toasts.join()).toContain('the model is away');
});

it('Shuffle goes through the sounds of the same kind only', async () => {
  studio.answers = [{ category: 'keys', notes: [note(64)] }];
  await studio.generate();
  const heard = new Set<string>();
  for (let i = 0; i < 4; i++) {
    const before = studio.tracks[0].sound;
    await studio.shuffle();
    expect(studio.tracks[0].sound).not.toBe(before);
    heard.add(studio.tracks[0].sound);
  }
  expect([...heard].sort()).toEqual(['Organ', 'Piano']);
});

it('a Shuffle that fails leaves the sound and says why', async () => {
  studio.answers = [{ category: 'keys', notes: [note(64)] }];
  await studio.generate();
  await studio.shuffle();
  const before = studio.tracks[0].sound;
  studio.refuse.add('setTrackInstrumentSampler');
  await studio.shuffle();
  expect(studio.tracks[0].sound).toBe(before);
  expect(studio.toasts.join()).toContain('Shuffle failed: setTrackInstrumentSampler refused');
});

canBeStopped({ studio: () => studio, generate: () => studio.generate(), button: 'sdk-generate-button' });
