import { expect, type Page } from '@playwright/test';
import type { InstanceId, Op } from '@signalsandsorcery/arranger-contract';
import type {
  ArrangementEditResult, ArrangementIpcReply, ArrangementLevelsEvent, ArrangementPlayheadSample,
  ArrangementViewState,
} from '../../src/shared/types/arrangement-editor.types';

// The same pane and preload protocol run in an isolated Electron window.
// Callers supply a fresh bound project, never a user's existing arrangement.
type Reply<T> = Promise<ArrangementIpcReply<T>>;
type Studio = Window & {
  electronAPI: {
    arrangement: {
      getView(projectId: string): Reply<ArrangementViewState>;
      enterMode(projectId: string): Reply<ArrangementViewState>;
      applyOps(id: string, ops: Op[], label: string): Reply<ArrangementEditResult>;
      getPosition(): Reply<ArrangementPlayheadSample | null>;
      on(channel: 'engine:arrangementLevels', fn: (levels: ArrangementLevelsEvent) => void): () => void;
    };
  };
};

export async function exerciseArrangerRow(page: Page) {
  const row = page.getByTestId('workstation-row-arrangement');
  const composer = page.getByTestId('workstation-row-composition');
  const pane = page.getByTestId('arrangement-pane');
  await expect(row).toHaveAttribute('data-collapsed', 'true');
  await row.getByRole('button', { name: 'Show arranger' }).click();
  await pane.getByTestId('arrangement-tab-arrangement').click();
  await expect(row).toHaveAttribute('data-transport-active', 'true');
  await expect(composer).toHaveAttribute('data-transport-active', 'false');
  await page.keyboard.press('Control+Alt+ArrowDown');
  await expect(row).toHaveAttribute('data-collapsed', 'true');
  await expect(pane).toBeAttached();
  await expect(pane).toBeHidden();
  await page.keyboard.press('Control+Alt+ArrowUp');
  await expect(pane).toBeVisible();
  await composer.getByTestId('deck-play-button').focus();
  await expect(composer).toHaveAttribute('data-transport-active', 'true');
  await expect(row).toHaveAttribute('data-transport-active', 'false');
}

export async function arrangementView(page: Page, projectId: string) {
  const reply = await page.evaluate(id => (window as unknown as Studio).electronAPI.arrangement.getView(id), projectId);
  expect(reply, 'The pane needs a project-scoped arrangement:getView reply').toMatchObject({
    ok: true, data: { projectId },
  });
  if (!reply.ok) throw Error(reply.error);
  return reply.data;
}

export async function exerciseArrangementEditor(page: Page, projectId: string, sceneIds: string[]) {
  await page.getByRole('button', { name: 'Show arranger' }).click();
  const empty = await arrangementView(page, projectId);
  expect(empty.doc).toBeNull();
  expect(empty.catalog.scenes.map(scene => scene.id)).toEqual(sceneIds);
  await page.getByTestId('arrangement-start').click();
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arranging');
  const { doc, selectedId } = await arrangementView(page, projectId);
  if (!doc || doc.id !== selectedId) throw Error('Start arrangement did not select a document');
  const blocks = page.getByTestId('arrangement-pane').locator('[data-sas-part="instance"]');
  await expect(blocks).toHaveCount(sceneIds.length);
  const ids = await blocks.evaluateAll(nodes => nodes.map(n => n.getAttribute('data-instance-id') as InstanceId));
  expect(Object.keys(doc.instances)).toHaveLength(sceneIds.length);
  expect(ids.map(id => doc.variants[doc.instances[id].variantId].sceneId)).toEqual(sceneIds);
  const first = doc.instances[ids[0]];
  const bars = doc.variants[first.variantId].lengthBars + 1;
  const label = blocks.first().locator('[data-sas-part="instance-label"]');
  const original = await label.innerText();
  // One external edit should update the mounted pane by push and undo as one batch.
  const edit = await page.evaluate(({ id, first, bars }) => (window as unknown as Studio).electronAPI.arrangement.applyOps(id, [
    { op: 'set_instance_label', instanceId: first.id, label: 'Cold open' },
    { op: 'set_variant_length', variantId: first.variantId, lengthBars: bars },
  ], 'Extend intro'), { id: doc.id, first, bars });
  expect(edit).toMatchObject({ ok: true, data: { ok: true, dropped: [], undo: { canUndo: true } } });
  await expect(label).toHaveText('Cold open');
  await expect(blocks.first()).toHaveAttribute('title', new RegExp(bars + ' bars'));
  const edited = (await arrangementView(page, projectId)).doc;
  expect(edited?.instances[first.id].label).toBe('Cold open');
  expect(edited?.variants[first.variantId].lengthBars).toBe(bars);
  await page.getByTestId('arrangement-undo').click();
  await expect(label).toHaveText(original);
  expect((await arrangementView(page, projectId)).doc).toEqual(doc);
  await page.getByTestId('arrangement-redo').click();
  await expect(label).toHaveText('Cold open');
  expect((await arrangementView(page, projectId)).doc).toEqual(edited);
  return edited;
}

export async function exerciseArrangementPlayback(page: Page, projectId: string, trackId: string) {
  const entered = await page.evaluate(id => (window as unknown as Studio).electronAPI.arrangement.enterMode(id), projectId);
  expect(entered, 'Arrange must cue the selected project and its real synth layer').toMatchObject({
    ok: true, data: { projectId, arrangeMode: true, catalog: { tracks: expect.arrayContaining([expect.objectContaining({ id: trackId })]) } },
  });
  const play = page.getByTestId('arrangement-play');
  await expect(play).toBeEnabled();
  await play.click();
  await expect(play).toHaveText('Stop');
  expect(await arrangementView(page, projectId)).toMatchObject({ owner: 'arrangement', playing: true });
  const position = () => page.evaluate(() => (window as unknown as Studio).electronAPI.arrangement.getPosition());
  const start = await position();
  if (!start.ok || !start.data?.playing) throw Error('Arrangement transport did not start');
  const seconds = start.data.positionSeconds;
  // Require the intended layer to meter, not just a moving ruler or metronome.
  const heard = await page.evaluate(id => new Promise<boolean>(resolve => {
    const timer = setTimeout(() => { off(); resolve(false); }, 6000);
    const off = (window as unknown as Studio).electronAPI.arrangement.on('engine:arrangementLevels', ({ tracks }) => {
      for (const [key, meter] of Object.entries(tracks)) {
        if (key.slice(key.indexOf('|') + 1) !== id || !(meter.peakDb > -60)) continue;
        clearTimeout(timer);
        off();
        resolve(true);
      }
    });
  }), trackId);
  expect(heard, 'No signal on the arranged synth layer').toBe(true);
  await expect.poll(async () => {
    const sample = await position();
    return sample.ok && sample.data?.playing ? sample.data.positionSeconds - seconds : 0;
  }).toBeGreaterThan(0.15);
  await play.click();
  await expect(play).toHaveText('Play');
  await expect.poll(position).toMatchObject({ ok: true, data: { playing: false } });
  await page.getByTestId('arrangement-mode').click();
  await expect(page.getByTestId('arrangement-mode')).toHaveText('Arrange');
  expect(await arrangementView(page, projectId)).toMatchObject({ playing: false, arrangeMode: false });
}
