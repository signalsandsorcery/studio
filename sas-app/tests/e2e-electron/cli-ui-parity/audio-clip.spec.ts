/** A file a panel puts on its track. The steps and assertions are the shared flow; this file is Desktop's adapter. */
import { test } from './_harness';
import { answerOpenDialog } from './open-dialog';
import { exerciseAudioClip, exerciseTrim } from '../../flows/audio-clip';

test('audio-clip: a file placed on a track is heard, moved, saved and undone', async ({ page, electronApp }, info) => {
  test.setTimeout(180_000);
  await exerciseAudioClip(page, { answerDialog: answerOpenDialog(electronApp, info) });
});

test('audio-clip: a trim is heard where it starts and ends, saved and undone', async ({ page, electronApp }, info) => {
  test.setTimeout(180_000);
  await exerciseTrim(page, { answerDialog: answerOpenDialog(electronApp, info) });
});
