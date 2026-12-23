import { test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseAudioClip, exerciseTrim } from '../flows/audio-clip';
import { answerFileChooser } from './helpers/file-chooser';
import { openNewProject } from './helpers/page-host';

test('audio-clip: a file placed on a track is heard, moved, saved and undone @web', async ({ page }) => {
  test.setTimeout(180_000);
  await openNewProject(page, 'Audio clip');
  await exerciseAudioClip(page, { answerDialog: answerFileChooser(page) });
});

test('audio-clip: a trim is heard where it starts and ends, saved and undone @web', async ({ page }) => {
  test.setTimeout(180_000);
  await openNewProject(page, 'Trim');
  await exerciseTrim(page, { answerDialog: answerFileChooser(page) });
});
