/** "Stop" while a panel generates. One set of tests for every panel that does. */
import type { GeneratorStudio } from './generator-studio';

interface Generating {
  /** The studio with the panel open and one part in it, as the test's own `beforeEach` left it. */
  studio: () => GeneratorStudio;
  /** Presses what generates, also when there are notes to lose. */
  generate: () => Promise<void>;
  /** The button that is there again afterwards. */
  button: string;
}

export function canBeStopped({ studio, generate, button }: Generating): void {
  const stop = 'sdk-stop-generating';

  it('Stop ends what is generated, and the track keeps what it had', async () => {
    const s = studio();
    const thinking = s.think();
    await generate();
    const before = JSON.stringify(s.tracks);
    expect(thinking()).toBe(1);
    expect(s.all(`[data-testid="${button}"]`)).toEqual([]);
    await s.press(stop);
    expect(thinking()).toBe(0);
    expect(JSON.stringify(s.tracks)).toBe(before);
    expect(s.toasts).toEqual([]);
    expect(s.all(`[data-testid="${stop}"]`)).toEqual([]);
    expect(s.all(`[data-testid="${button}"]`).length).toBeGreaterThan(0);
  });

  it('a track deleted meanwhile takes what is generated for it along, without a word', async () => {
    const s = studio();
    const thinking = s.think();
    await generate();
    const { length } = s.tracks;
    await s.press(s.all('[data-testid$="delete-button"], [data-testid*="group-delete"], [title^="Delete"], [title^="Remove"]')[0]);
    const sure = s.all('[data-testid$="-confirm"]').pop();
    if (sure) await s.press(sure);
    expect(s.tracks.length).toBeLessThan(length);
    expect(thinking()).toBe(0);
    expect(s.toasts).toEqual([]);
  });
}
