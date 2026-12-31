/** The whole Drums panel, as a musician uses it: patterns, sounds and fills. */
import type { ComponentType } from 'react';
import { GeneratorStudio } from '../../sas-plugin-sdk/test-support/generator-studio';
import { canBeStopped } from '../../sas-plugin-sdk/test-support/can-be-stopped';
import Plugin from '../index';

const Panel = new Plugin().getUIComponent() as ComponentType<never>;
const hit = (startBeat: number) => ({ pitch: 36, startBeat, durationBeats: 0.25, velocity: 100 });
const files = ['kick/a', 'kick/b', 'snare/a', 'snare/b'].map((f) => `/drums/${f}.wav`);

class Drums extends GeneratorStudio {
  answers: unknown[] = [];
  kits: Record<string, string> = {};

  constructor() {
    super(() => ({}));
    this.give({
      createTrack: async ({ name }: { name: string }) => {
        if (this.tracks.length >= 16) throw new Error('Maximum tracks reached'); // as the app
        return this.put(name);
      },
      isSamplePackCurrent: async () => true,
      getSamplePackRoot: async () => '/drums',
      getSamplePackInstalledVersion: async () => '1',
      listAudioFiles: async () => files,
      readTextFile: async () => null,
      setTrackVolume: async () => undefined,
      setTrackPan: async () => undefined,
      setTrackDrumKit: async (id: string, kit: { samplePath: string }) => { this.kits[id] = kit.samplePath; },
      groupTrackAlternatives: async () => undefined,
      removeTrackAlternative: async () => undefined,
      getValidRoles: () => ['kick', 'snare'],
      postProcessMidi: async (notes: unknown) => notes,
      generateWithLLM: async () => {
        const next = this.answers.shift();
        if (!next) throw new Error('the model is away');
        return { content: JSON.stringify(next) };
      },
    });
  }

  /** A track with a pattern and a sound, as a saved project has it. */
  part(role: string): string {
    const { id, dbId } = this.put(role);
    const track = this.tracks.find((t) => t.id === id)!;
    Object.assign(track, { role, notes: [{ ...hit(0), pitch: 60 }] });
    this.data[`track:${dbId}:role`] = role;
    this.data[`track:${dbId}:prompt`] = `a ${role}`;
    this.data[`track:${dbId}:samplePath`] = `/drums/${role}/a.wav`;
    return id;
  }

  fills(): string[] {
    return this.tracks.filter((t) => t.name.startsWith('Fill')).map((t) => t.role ?? '');
  }

  async regenerate(words = ''): Promise<void> {
    await this.press(this.all('[data-testid^="drum-fill-regen-"]')[0]);
    if (words) await this.enter(this.all('input[placeholder^="Describe the fill"]')[0], words);
    await this.press('text:Go');
    await this.wait(20);
  }
}

const fill = (name: string, ...roles: string[]) => ({ name, lengthBars: 1, parts: roles.map((role) => ({ role, notes: [hit(14), hit(15)] })) });
let studio: Drums;

beforeEach(() => {
  for (const level of ['warn', 'error', 'log'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  studio = new Drums();
});
afterEach(async () => {
  await studio.close();
  jest.restoreAllMocks();
});

describe('fills', () => {
  beforeEach(async () => {
    studio.part('kick');
    studio.part('snare');
    await studio.open(Panel);
    studio.answers = [fill('Roll', 'snare')];
    await studio.press('drum-fills-add');
    await studio.wait(20);
    expect(studio.fills()).toEqual(['snare']);
  });

  it('a new one plays the sound of the pattern, in the last bar only', () => {
    const made = studio.tracks[2];
    expect(studio.kits[made.id]).toBe('/drums/snare/a.wav');
    expect(made.notes.map((n) => n.startBeat)).toEqual([14, 15]);
    expect(studio.text()).toContain('Roll');
  });

  it('made again with the same sounds, it keeps its track and gets the new notes', async () => {
    const before = studio.tracks[2].id;
    studio.answers = [{ name: 'Stutter', lengthBars: 1, parts: [{ role: 'snare', notes: [hit(13)] }] }];
    await studio.regenerate('stutter');
    expect(studio.tracks[2]).toMatchObject({ id: before, notes: [{ startBeat: 13 }] });
    expect(studio.text()).toContain('Stutter');
  });

  it('made again with other sounds, it takes the place of the old one', async () => {
    studio.answers = [fill('Stomp', 'kick', 'snare')];
    await studio.regenerate();
    expect(studio.fills().sort()).toEqual(['kick', 'snare']);
    expect(studio.text()).toContain('Stomp');
    expect(studio.text()).not.toContain('Roll');
  });

  it.each(['createTrack', 'writeMidiClip', 'setTrackDrumKit'])('stays as it was when a new one with other sounds cannot be made (%s)', async (step) => {
    const before = JSON.stringify(studio.tracks);
    studio.answers = [fill('Stomp', 'kick', 'snare')];
    studio.refuse.add(step);
    await studio.regenerate();
    expect(studio.toasts.join()).toContain('Fill regeneration failed');
    expect(JSON.stringify(studio.tracks)).toBe(before);
    expect(studio.text()).toContain('Roll');
  });

  it('gives way first when both do not fit side by side', async () => {
    while (studio.tracks.length < 15) studio.part('snare');
    await studio.open(Panel);
    studio.answers = [fill('Stomp', 'kick', 'snare')];
    await studio.regenerate();
    expect(studio.fills().sort()).toEqual(['kick', 'snare']);
    expect(studio.tracks).toHaveLength(16);
  });

  it('stays as it was when the model has no answer', async () => {
    await studio.regenerate();
    expect(studio.fills()).toEqual(['snare']);
    expect(studio.toasts.join()).toContain('the model is away');
  });

  it('is gone with its notes when it is deleted, and stays gone', async () => {
    await studio.press(studio.all('[data-testid^="drum-fill-delete-"]')[0]);
    expect(studio.tracks).toHaveLength(2);
    await studio.open(Panel);
    expect(studio.text()).not.toContain('Roll');
  });
});

describe('a pattern', () => {
  const generate = async (): Promise<void> => {
    await studio.press(studio.all('[data-testid="sdk-generate-button"]')[0]);
    const sure = studio.all('[data-testid="track-regenerate-confirm-confirm"]');
    if (sure.length > 0) await studio.press(sure[0]); // there are notes to lose
    await studio.wait(20);
  };

  it('gets notes at the pitch of the sample, a role and a sound', async () => {
    const id = studio.part('kick');
    await studio.open(Panel);
    studio.answers = [{ role: 'snare', notes: [hit(1), hit(3)] }];
    await generate();
    expect(studio.tracks[0]).toMatchObject({ role: 'snare', notes: [{ pitch: 60, startBeat: 1 }, { pitch: 60, startBeat: 3 }] });
    expect(studio.kits[id]).toContain('/drums/snare/');
  });

  it('keeps its chosen sound when regenerating MIDI for the same drum role', async () => {
    const id = studio.part('kick');
    await studio.open(Panel);
    studio.kits = {};
    studio.answers = [{ role: 'kick', notes: [hit(1), hit(2.5)] }];
    await generate();
    expect(studio.tracks[0]).toMatchObject({
      role: 'kick',
      notes: [{ pitch: 60, startBeat: 1 }, { pitch: 60, startBeat: 2.5 }],
    });
    expect(studio.kits[id]).toBeUndefined();
    expect(studio.data['track:db-1:samplePath']).toBe('/drums/kick/a.wav');
  });

  it('says so when its sound cannot be loaded, and does not name a sound that does not play', async () => {
    studio.part('kick');
    await studio.open(Panel);
    studio.refuse.add('setTrackDrumKit');
    studio.answers = [{ role: 'snare', notes: [hit(1)] }];
    await generate();
    expect(studio.toasts.join()).toContain('setTrackDrumKit refused');
    expect(studio.data['track:db-1:samplePath']).toBe('/drums/kick/a.wav');
  });

  it('whose part has no samples says that it is silent', async () => {
    studio.part('kick');
    delete studio.data['track:db-1:samplePath'];
    studio.give({ listAudioFiles: async () => files.filter((f) => f.includes('snare')) });
    await studio.open(Panel);
    studio.answers = [{ role: 'kick', notes: [hit(1)] }];
    await generate();
    expect(studio.toasts.join()).toContain('no sample for "kick"');
  });

  it('keeps its notes when the model has no answer', async () => {
    studio.part('kick');
    await studio.open(Panel);
    await generate();
    expect(studio.tracks[0].notes).toHaveLength(1);
    expect(studio.text() + studio.toasts.join()).toContain('the model is away');
  });
});

describe('another sound', () => {
  const shuffle = async (): Promise<void> => {
    await studio.press(studio.all('[data-testid="sdk-shuffle-button"]')[0]);
  };

  it('is loaded, and is there again after reopening', async () => {
    const id = studio.part('kick');
    await studio.open(Panel);
    await shuffle();
    expect(studio.kits[id]).toBe('/drums/kick/b.wav');
    expect(studio.data['track:db-1:samplePath']).toBe('/drums/kick/b.wav');
  });

  it('that cannot be loaded is not kept as the sound of the track', async () => {
    studio.part('kick');
    await studio.open(Panel);
    studio.refuse.add('setTrackDrumKit');
    await shuffle();
    expect(studio.toasts.join()).toContain('Shuffle failed');
    expect(studio.data['track:db-1:samplePath']).toBe('/drums/kick/a.wav');
  });
});

describe('while a pattern is generated', () => {
  beforeEach(async () => {
    studio.part('kick');
    await studio.open(Panel);
  });
  canBeStopped({
    studio: () => studio, button: 'sdk-generate-button',
    generate: async () => {
      await studio.press('sdk-generate-button');
      await studio.press('track-regenerate-confirm-confirm');
    },
  });
});
