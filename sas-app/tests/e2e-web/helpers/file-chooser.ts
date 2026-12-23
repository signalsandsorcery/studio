import type { Page } from '@playwright/test';
import type { PickedFile } from '../../flows/sample-track';

/** Answers the browser's next file chooser with these files. */
export const answerFileChooser = (page: Page) => async (files: PickedFile[], press: () => Promise<void>): Promise<void> => {
  const chooser = page.waitForEvent('filechooser');
  await press();
  await (await chooser).setFiles(files.map(f => ({ name: f.name, mimeType: 'audio/wav', buffer: f.bytes })));
};
