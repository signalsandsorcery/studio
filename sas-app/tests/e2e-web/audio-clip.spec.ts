import { test } from '../e2e-electron/fixtures/web-fixture';
import { exerciseAudioClip } from '../flows/audio-clip';
import { answerFileChooser } from './helpers/file-chooser';
import { openNewProject } from './helpers/page-host';

test('audio-clip: a file placed on a track is heard, moved, saved and undone @web', async ({ page }) => {
  test.setTimeout(180_000);
  await openNewProject(page, 'Audio clip');
  await exerciseAudioClip(page, { answerDialog: answerFileChooser(page) });
});
