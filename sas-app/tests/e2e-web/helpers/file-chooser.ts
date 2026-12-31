import type { Page } from '@playwright/test';
import type { PickedFile } from '../../flows/sample-track';

/** Answers the browser's next file chooser with these files. */
export const answerFileChooser = (page: Page) => async (files: PickedFile[], press: () => Promise<void>): Promise<void> => {
  const chooser = page.waitForEvent('filechooser');
  await press();
  await (await chooser).setFiles(files.map(f => ({ name: f.name, mimeType: 'audio/wav', buffer: f.bytes })));
};

const LOOPS = '@signalsandsorcery/loops';

/** What the Loops panel does with a file from disk, for a page that does not show that panel: import it, fit it to the scene, and make a track of it. */
export async function importLoop(page: Page, file: PickedFile): Promise<string> {
  const loops = <T>(method: string, ...args: unknown[]): Promise<T> => page.evaluate(([plugin, name, list]) =>
    (window as unknown as { electronAPI: { pluginHost: { invoke(p: string, m: string, a: readonly unknown[]): Promise<unknown> } } })
      .electronAPI.pluginHost.invoke(plugin, name, list), [LOOPS, method, args] as const) as Promise<T>;
  let picked!: Promise<string[] | null>;
  await answerFileChooser(page)([file], async () => {
    picked = loops('showOpenDialog', { filters: [{ name: 'Audio', extensions: ['wav'] }] });
  });
  const { samples } = await loops<{ samples: { id: string }[] }>('importSamples', await picked);
  const fitted = await loops<{ id: string }>('fitSampleToScene', samples[0]!.id);
  return (await loops<{ id: string }>('createSampleTrack', fitted.id)).id;
}
