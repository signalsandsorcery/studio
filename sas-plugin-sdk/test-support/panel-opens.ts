/**
 * The first test of every panel package: its panel opens in a test at all. It turns red when the package's tests load a
 * second React (the linked SDK has its own), because then no panel can be mounted and no other test can look at one.
 */
import type { ComponentType } from 'react';
import { GeneratorStudio } from './generator-studio';

export function panelOpens(Plugin: new () => { getUIComponent(): unknown }, more: Record<string, unknown> = {}): void {
  it('the panel opens and closes', async () => {
    const studio = new GeneratorStudio(() => ({}), more);
    await studio.open(new Plugin().getUIComponent() as ComponentType<never>);
    expect(studio.all('body > div *').length).toBeGreaterThan(0);
    await studio.close();
    expect(studio.all('body > div')).toEqual([]);
  });
}
