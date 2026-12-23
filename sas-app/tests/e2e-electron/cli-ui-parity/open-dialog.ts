import { writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { ElectronApplication, TestInfo } from '@playwright/test';
import type { PickedFile } from '../../flows/sample-track';

/** Answers the next native Open dialog with these files, written to the test's own folder. */
export const answerOpenDialog = (app: ElectronApplication, info: TestInfo) =>
  async (files: PickedFile[], press: () => Promise<void>): Promise<void> => {
    const filePaths = await Promise.all(files.map(async file => {
      const at = info.outputPath(path.basename(file.name));
      await writeFile(at, file.bytes);
      return at;
    }));
    await app.evaluate(({ dialog }, filePaths) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original;
        return { canceled: false, filePaths };
      };
    }, filePaths);
    await press();
  };
