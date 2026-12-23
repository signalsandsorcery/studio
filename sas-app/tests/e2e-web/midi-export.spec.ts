/** The MIDI files a musician takes to another program: read from the bytes the page saves. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { readMidiFile, unzip } from '../flows/midi-files';
import { apiReady, openPanel } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

type Saving = Window & { savedZips: Promise<number[]>[] };

test('midi export: a chord on the first beat stays a chord, in every track, and each file ends once @web', async ({ page }) => {
  const { plugin } = await openNewProject(page, 'First chord');
  const parts = {
    Chords: [[60, 0], [64, 0], [67, 0], [60, 2], [65, 2], [69, 2]],
    Bass: [[36, 0], [48, 0], [36, 1.5]],
  };
  for (const [name, notes] of Object.entries(parts)) {
    const track = await plugin<{ id: string }>('createTrack', [{ name, role: 'lead' }]);
    await plugin('writeMidiClip', [track.id, { startTime: 0, endTime: 8, tempo: 120,
      notes: notes.map(([pitch, startBeat]) => ({ pitch, startBeat, durationBeats: 1, velocity: 100 })) }]);
  }
  await page.reload();
  await apiReady(page);
  await openPanel(page, 'synths');
  // The bytes the page hands to the browser for saving, whatever the browser then does with a download.
  await page.evaluate(() => {
    const saving = window as unknown as Saving;
    saving.savedZips = [];
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (what: Blob | MediaSource) => {
      if (what instanceof Blob) saving.savedZips.push(what.arrayBuffer().then((bytes) => Array.from(new Uint8Array(bytes))));
      return make(what);
    };
  });
  await page.getByTestId('export-midi-tracks-button').filter({ visible: true }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as Saving).savedZips.length)).toBe(1);
  const files = unzip(Buffer.from(await page.evaluate(() => (window as unknown as Saving).savedZips[0])));
  expect([...files.keys()].sort()).toEqual(['Bass.mid', 'Chords.mid']);
  for (const [name, notes] of Object.entries(parts)) {
    const midi = readMidiFile(files.get(`${name}.mid`)!);
    expect(midi.notes, name).toEqual(notes.map(([pitch, beat]) => ({ pitch, beat })));
    expect(midi.ends, `${name}: one track with one end mark`).toEqual([1]);
  }
});
