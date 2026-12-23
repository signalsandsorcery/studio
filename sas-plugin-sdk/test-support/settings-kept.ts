/** Two changes of a group's settings in the same moment, whoever makes them: both are kept. One set of tests for every group panel. */
import type { ComponentType } from 'react';
import type { GeneratorStudio } from './generator-studio';

interface Group {
  /** The studio with the panel open, as the test's own `beforeEach` left it. */
  studio: () => GeneratorStudio;
  Panel: ComponentType<never>;
  /** Two controls and a choice for each that is not the first one. */
  one: [string, string];
  other: [string, string];
  generate: () => Promise<void>;
  /** The control that says how many voices there are. */
  voices: string;
}

export function settingsAreKept({ studio, Panel, one, other, generate, voices }: Group): void {
  const shown = (): string[] => [studio().value(one[0]), studio().value(other[0])];
  const both = [one[1], other[1]];

  it('a setting changed before the project\'s own were read leaves the others as they were', async () => {
    const s = studio();
    await s.enter(...one);
    const go = s.hold('getSceneData');
    await s.open(Panel);
    await s.enter(...other);
    expect(s.value(other[0])).toBe(other[1]);
    await go();
    expect(shown()).toEqual(both);
    await s.open(Panel);
    expect(shown()).toEqual(both);
  });

  it('a setting changed while a run is busy is there when it ends', async () => {
    const s = studio();
    await s.enter(...one);
    const go = s.hold('generateWithLLMTools');
    await generate();
    await s.enter(...other);
    await go();
    expect(s.tracks.length).toBeGreaterThan(1);
    expect(shown()).toEqual(both);
    await s.open(Panel);
    expect(shown()).toEqual(both);
  });

  it('a setting changed just before a voice is removed stays, and so does the smaller number', async () => {
    const s = studio();
    await s.enter(...one);
    await generate();
    const count = s.tracks.length;
    const go = s.hold('getSceneData');
    await s.enter(...other);
    await s.press(s.all('[data-testid="sdk-delete-button"]').slice(-1)[0]);
    await s.press(s.all('[data-testid$="-confirm"]').slice(-1)[0]);
    await go();
    expect(s.tracks).toHaveLength(count - 1);
    await s.open(Panel);
    expect([...shown(), s.value(voices)]).toEqual([...both, String(count - 1)]);
  });
}
