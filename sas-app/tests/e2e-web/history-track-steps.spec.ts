/**
 * Web records one Undo step each for adding a track, renaming it and writing its notes, as Desktop does.
 */
import { test, expect } from '../e2e-electron/fixtures/web-fixture';
import { bootstrapWorkstation } from './helpers/e2e-bootstrap';

test('history-track-steps: add, rename and notes are one Undo step each and round-trip @web', async ({ page }) => {
  await bootstrapWorkstation(page);
  const r = await page.evaluate(async () => {
    const api = (window as unknown as {
      electronAPI: {
        pluginHost: { invoke: (pluginId: string, method: string, args?: unknown[], sceneId?: string | null) => Promise<unknown> };
        undo: {
          undo: () => Promise<{ success?: boolean; label?: string }>;
          redo: () => Promise<{ success?: boolean; label?: string }>;
          canUndo: () => Promise<boolean>;
        };
      };
    }).electronAPI;
    const synth = '@signalsandsorcery/synth-generator';
    const names = async () =>
      ((await api.pluginHost.invoke(synth, 'getSceneTracks', [])) as Array<{ id: string; name: string }>).map((t) => t.name);
    const added = (await api.pluginHost.invoke(synth, 'addTrack', [{ name: 'Undo Lead' }])) as { id: string };
    await api.pluginHost.invoke(synth, 'setTrackName', [added.id, 'Undo Hook']);
    await api.pluginHost.invoke(synth, 'writeMidiClip', [added.id, { notes: [{ pitch: 64, velocity: 90, startBeat: 0, durationBeats: 1 }] }]);
    const noteCount = async () =>
      ((await api.pluginHost.invoke(synth, 'readMidiNotes', [added.id])) as { notes: unknown[] }).notes.length;
    const labels: string[] = [];
    labels.push(String((await api.undo.undo()).label));
    const notesAfterUndo = await noteCount();
    labels.push(String((await api.undo.undo()).label));
    const namesAfterRename = await names();
    labels.push(String((await api.undo.undo()).label));
    const namesAfterAdd = await names();
    const redone = [(await api.undo.redo()).label, (await api.undo.redo()).label, (await api.undo.redo()).label];
    return { labels, notesAfterUndo, namesAfterRename, namesAfterAdd, redone, namesAtEnd: await names(), notesAtEnd: await noteCount() };
  });
  expect(r.labels).toEqual(['Write notes', 'Rename track', 'Add track']);
  expect(r.notesAfterUndo).toBe(0);
  expect(r.namesAfterRename).toContain('Undo Lead');
  expect(r.namesAfterAdd).not.toContain('Undo Lead');
  expect(r.redone).toEqual(['Add track', 'Rename track', 'Write notes']);
  expect(r.namesAtEnd).toContain('Undo Hook');
  expect(r.notesAtEnd).toBe(1);
});
