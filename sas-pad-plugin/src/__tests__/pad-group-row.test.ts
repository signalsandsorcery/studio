/** The pads' row as a musician uses it: the whole panel on a stand-in studio, asked for what is shown and what sounds. */
import { GeneratorStudio } from '../../../sas-plugin-sdk/test-support/generator-studio';
import { canBeStopped } from '../../../sas-plugin-sdk/test-support/can-be-stopped';
import { settingsAreKept } from '../../../sas-plugin-sdk/test-support/settings-kept';
import { PadGeneratorPanel } from '../../PadGeneratorPanel';
import { PAD_VOICE_META_KEY } from '../pad-voice-meta';

let s: GeneratorStudio;
let quiet: jest.SpyInstance[];

/** A full C major or G major voicing for every slot it is asked for. */
const model = (): Record<string, unknown> => ({
  slots: Array.from({ length: 32 }, (_, slotIndex) => ({ slotIndex, pitches: slotIndex % 2 ? [55, 59, 62, 67] : [52, 55, 60, 64] })),
});

beforeEach(async () => {
  quiet = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined)];
  s = new GeneratorStudio(model);
  const { dbId } = s.put('pad');
  s.data[`track:${dbId}:${PAD_VOICE_META_KEY}`] = { groupId: dbId, voiceIndex: 0, label: 'patch A' };
  await s.open(PadGeneratorPanel);
});
afterEach(async () => {
  await s.close();
  quiet.forEach((q) => q.mockRestore());
});

async function generate(prompt = 'warm slow pads'): Promise<void> {
  await s.enter('pad-group-prompt', prompt);
  await s.press('pad-generate');
}
const starts = (n: number): number[] => [...new Set(s.tracks[n].notes.map((x) => x.startBeat))].sort((a, b) => a - b);
const labels = (): string[] => s.all('[data-testid="sdk-part-label"]').map((e) => e.textContent ?? '');
const inRow = (n: number, id: string): HTMLElement => s.all(`[data-testid="${id}"]`)[n];

it('Generate needs words; then every patch has its own sound and its own bars', async () => {
  await expect(s.press('pad-generate')).rejects.toThrow('cannot be pressed');
  await generate();
  expect(s.asked[0]).toContain('warm slow pads');
  expect(s.text()).toContain('Pads · 2 patches');
  expect(s.tracks).toHaveLength(2);
  expect(starts(0)).toEqual([0, 8]);
  expect(starts(1)).toEqual([4, 12]);
  expect(s.tracks[0].sound).not.toBe(s.tracks[1].sound);
});

it('Enter in the words generates too', async () => {
  await s.enter('pad-group-prompt', 'dark pads');
  await s.key('pad-group-prompt', 'Enter');
  expect(s.tracks).toHaveLength(2);
});

it('a second Generate asks before it replaces the notes', async () => {
  await generate();
  await s.press('pad-generate');
  expect(s.text()).toContain('All 2 patches are rewritten');
  await s.press('pad-group-regenerate-confirm-db-1-cancel');
  expect(s.asked).toHaveLength(1);
  await s.press('pad-generate');
  await s.press('pad-group-regenerate-confirm-db-1-confirm');
  expect(s.asked).toHaveLength(2);
});

it('the number of patches, the voicing and the rests are what is played', async () => {
  await s.enter('pad-voice-count', '4');
  await s.enter('pad-voicing', 'partial');
  await s.enter('pad-rests', 'half-bar');
  await generate();
  expect(s.tracks.map((t) => t.notes[0].startBeat)).toEqual([0, 4, 8, 12]);
  expect(s.tracks[0].notes.length).toBeLessThanOrEqual(3);
  expect(s.tracks[0].notes[0].durationBeats).toBeLessThanOrEqual(2);
});

it('a rhythmic length offers its patterns, and the pattern is what is played', async () => {
  expect(s.all('[data-testid="pad-pattern"]')).toEqual([]);
  await s.enter('pad-duration', 'half');
  await generate();
  expect(starts(0)).toEqual([0, 4, 8, 12]);
  await s.enter('pad-duration', 'rhythmic');
  await expect(s.enter('pad-rests', 'sparse')).rejects.toThrow('cannot be chosen');
  const other = [...(s.at('pad-pattern') as HTMLSelectElement).options].map((o) => o.value);
  const heard = new Set<string>();
  for (const pattern of other.slice(0, 2)) {
    await s.enter('pad-pattern', pattern);
    await s.press('pad-generate');
    await s.press('pad-group-regenerate-confirm-db-1-confirm');
    heard.add(JSON.stringify(starts(0)));
  }
  expect(heard.size).toBe(2);
});

it('the settings are there again when the project is opened again', async () => {
  await s.enter('pad-voice-count', '3');
  await s.enter('pad-duration', 'rhythmic');
  await s.enter('pad-voicing', 'partial');
  const pattern = [...(s.at('pad-pattern') as HTMLSelectElement).options].slice(-1)[0].value;
  await s.enter('pad-pattern', pattern);
  await s.open(PadGeneratorPanel);
  expect(['pad-voice-count', 'pad-duration', 'pad-voicing', 'pad-pattern'].map((id) => s.value(id))).toEqual(['3', 'rhythmic', 'partial', pattern]);
});

it('words that name the number of patches also set the control, so the next change keeps them', async () => {
  await generate('three patches of warm half note pads, 3 patches');
  expect(s.tracks).toHaveLength(3);
  expect(s.value('pad-voice-count')).toBe('3');
  await s.enter('pad-voicing', 'partial');
  await s.press('pad-generate');
  await s.press('pad-group-regenerate-confirm-db-1-confirm');
  expect(s.tracks).toHaveLength(3);
});

it('M and S are for all patches', async () => {
  await generate();
  expect(s.heard()).toHaveLength(2); // heard at once
  await s.press(s.all('button[title="Mute group"]')[0]);
  expect(s.heard()).toEqual([]);
  await s.press(s.all('button[title="Mute group"]')[0]);
  expect(s.heard()).toHaveLength(2);
  const other = s.put('drums');
  s.tracks.find((t) => t.id === other.id)!.notes = [{ pitch: 36, startBeat: 0, durationBeats: 1 }];
  await s.press(s.all('button[title="Solo group"]')[0]);
  expect(s.heard()).not.toContain('drums');
  expect(s.heard()).toHaveLength(2);
  await s.press(s.all('button[title="Solo group"]')[0]);
  expect(s.heard()).toContain('drums');
  await s.press(s.all('button[title="Mute group"]')[0]);
  expect(s.heard()).toEqual(['drums']);
});

it('deleting the first patch keeps the words and the settings, and the rest becomes the stack', async () => {
  await s.enter('pad-voice-count', '3');
  await s.enter('pad-voicing', 'partial');
  await generate();
  await s.wordsSaved();
  const kept = s.tracks.slice(1).map((t) => t.dbId);
  await s.press(inRow(0, 'sdk-delete-button'));
  await s.press(s.all('[data-testid$="-confirm"]').slice(-1)[0]);
  expect(s.tracks.map((t) => t.dbId)).toEqual(kept);
  expect(s.text()).toContain('Pads · 2 patches');
  expect(s.value('pad-group-prompt')).toBe('warm slow pads');
  expect([s.value('pad-voice-count'), s.value('pad-voicing')]).toEqual(['2', 'partial']);
  expect(labels()).toEqual(['patch A', 'patch B']);
  expect(Object.keys(s.data).filter((k) => k.includes('db-1:'))).toEqual([]);
});

it('a patch whose data cannot be moved is not deleted, and that is told', async () => {
  await generate();
  s.refuse.add('setSceneData');
  await s.press(inRow(0, 'sdk-delete-button'));
  await s.press(s.all('[data-testid$="-confirm"]').slice(-1)[0]);
  expect(s.tracks).toHaveLength(2);
  expect(s.toasts.join()).toContain('Failed to delete patch');
});

it('✕ asks, and then removes every patch and its data', async () => {
  await generate();
  await s.press(s.all('button[title="Delete pads"]')[0]);
  expect(s.text()).toContain('Removes all 2 patch tracks');
  await s.press('text:Cancel');
  expect(s.tracks).toHaveLength(2);
  await s.press(s.all('button[title="Delete pads"]')[0]);
  await s.press('text:Delete');
  expect(s.tracks).toEqual([]);
  expect(Object.keys(s.data).filter((k) => k.startsWith('track:'))).toEqual([]);
});

it('the arrow folds the patches away and keeps the controls', async () => {
  await generate();
  expect(s.all('[data-testid="sdk-track-row"]')).toHaveLength(2);
  await s.press('sdk-group-collapse');
  expect(s.all('[data-testid="sdk-track-row"]')).toHaveLength(0);
  expect(s.at('pad-generate')).toBeTruthy();
});

settingsAreKept({
  studio: () => s, Panel: PadGeneratorPanel, one: ['pad-voicing', 'partial'], other: ['pad-duration', 'rhythmic'], generate,
  voices: 'pad-voice-count',
});

canBeStopped({ studio: () => s, generate, button: 'pad-generate' });
