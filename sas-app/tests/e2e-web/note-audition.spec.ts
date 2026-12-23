/** Notes are heard as they are drawn, judged by the sound at the master, not by what a call answers. */
import { expect, test } from '../e2e-electron/fixtures/web-fixture';
import { openPanel } from '../flows/studio-page';
import { openNewProject } from './helpers/page-host';

type Lab = {
  __analysers: AnalyserNode[];
  electronAPI: {
    undo: { canUndo(): Promise<boolean>; undo(): Promise<{ success?: boolean }> };
    deck: { getState(id: string): Promise<{ deck?: { playing: boolean } }> };
  };
};

test('a drawn note is heard at once and ends within a second; a muted track and a resize stay silent @web', async ({ page }) => {
  await page.addInitScript(() => {
    const lab = window as unknown as Lab;
    lab.__analysers = [];
    const create = AudioContext.prototype.createAnalyser;
    AudioContext.prototype.createAnalyser = function () {
      const node = create.call(this);
      lab.__analysers.push(node);
      return node;
    };
  });
  const { plugin } = await openNewProject(page, 'Audition');
  const track = await plugin<{ id: string }>('createTrack', [{ name: 'Lead', role: 'lead' }]);
  await plugin('writeMidiClip', [track.id, { notes: [{ pitch: 66, startBeat: 2, durationBeats: 1, velocity: 100 }] }]);
  await openPanel(page, 'synths');
  const row = page.locator(`[data-testid="sdk-track-row-wrapper"][data-track-id="${track.id}"]`);
  await row.getByTestId('sdk-plugin-button').click();
  await row.getByTestId('sdk-drawer-tab-edit').click();
  const notes = row.getByTestId('sdk-pr-note');
  await expect(notes).toHaveCount(1);
  const count = async () => (await plugin<{ notes: unknown[] }>('readMidiNotes', [track.id])).notes.length;

  /** Does `act`, and tells when the master was first and last heard after it, in ms, or null for silence throughout. */
  const heard = async (act: () => Promise<void>) => {
    await page.evaluate(() => {
      const lab = window as unknown as Lab & { __heard: { first: number | null; last: number; from: number; timer: number } };
      const probe = lab.__heard = { first: null as number | null, last: 0, from: 0, timer: 0 };
      // The clock starts at the last press or move, so a slow test machine does not count against the sound.
      for (const type of ['pointerup', 'pointermove'] as const) {
        window.addEventListener(type, () => { if (probe.first === null) probe.from = performance.now(); }, true);
      }
      const data = new Float32Array(256);
      probe.timer = window.setInterval(() => {
        // The first two are the master's left and right.
        const loud = lab.__analysers.slice(0, 2).some((node) => {
          node.getFloatTimeDomainData(data);
          return data.some((x) => Math.abs(x) > 0.0005);
        });
        if (!loud) return;
        probe.last = performance.now();
        probe.first ??= probe.last;
      }, 5);
    });
    await act();
    await page.waitForTimeout(1500);
    return page.evaluate(() => {
      const { first, last, from, timer } = (window as unknown as { __heard: { first: number | null; last: number; from: number; timer: number } }).__heard;
      window.clearInterval(timer);
      return first === null ? null : { after: first - from, until: last - from };
    });
  };
  const box = async () => (await notes.first().boundingBox())!;
  const drawAt = async (dx: number, dy: number) => { const b = await box(); await page.mouse.click(b.x + 3 + dx, b.y + b.height / 2 + dy); };

  expect(await heard(async () => {}), 'nothing sounds before').toBeNull();
  const beat = (await box()).width;
  const drawn = await heard(() => drawAt(-beat, 0));
  expect(drawn, 'the drawn note is heard').not.toBeNull();
  expect(drawn!.after).toBeLessThan(400);
  expect(drawn!.until, 'and has ended within a second').toBeLessThan(1000);
  await expect(notes).toHaveCount(2);
  await expect.poll(count).toBe(2);
  const deck = await page.evaluate(() => (window as unknown as Lab).electronAPI.deck.getState('loop-a'));
  expect(deck.deck?.playing, 'the transport was not touched').toBe(false);

  // One Undo takes the drawn note away: its sound was no step of its own.
  await plugin('auditionNote', [track.id, 60, 100, 200]);
  await page.evaluate(() => (window as unknown as Lab).electronAPI.undo.undo());
  await expect.poll(count).toBe(1);
  await expect(notes).toHaveCount(1);

  const drag = async (fromX: number, dx: number, dy: number) => {
    const b = await box();
    await page.mouse.move(b.x + fromX, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + fromX + dx, b.y + b.height / 2 + dy, { steps: 4 });
    await page.mouse.up();
  };
  const height = (await box()).height;
  expect(await heard(() => drag(beat / 2, 0, -2 * height)), 'a note moved to another pitch is heard').not.toBeNull();
  expect(await heard(() => drag(beat - 2, beat, 0)), 'a note made longer is not').toBeNull();
  expect((await box()).width).toBeGreaterThan(beat * 1.5);

  await plugin('setTrackMute', [track.id, true]);
  expect(await heard(() => drawAt(-beat, 0)), 'a muted track stays silent').toBeNull();
  await expect(notes).toHaveCount(2);

  // While the scene plays (silent here: its only notes are on the muted track) a note of another track is heard too.
  const other = await plugin<{ id: string }>('createTrack', [{ name: 'Other', role: 'lead' }]);
  const playing = () => page.evaluate(() => (window as unknown as Lab).electronAPI.deck.getState('loop-a').then((s) => s.deck?.playing));
  await page.getByTestId('deck-play-button').click();
  await expect.poll(playing).toBe(true);
  expect(await heard(async () => {}), 'the scene itself is silent').toBeNull();
  expect(await heard(async () => { await plugin('auditionNote', [other.id, 64, 100, 200]); }), 'the note is heard over it').not.toBeNull();
  expect(await playing(), 'and the scene plays on').toBe(true);
});
