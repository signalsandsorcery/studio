/** The ensemble's row as a musician uses it: the whole panel on a stand-in studio, asked for what is shown and what sounds. */
import { GeneratorStudio } from '../../../sas-plugin-sdk/test-support/generator-studio';
import { canBeStopped } from '../../../sas-plugin-sdk/test-support/can-be-stopped';
import { settingsAreKept } from '../../../sas-plugin-sdk/test-support/settings-kept';
import { EnsembleGeneratorPanel } from '../../EnsembleGeneratorPanel';
import { ENSEMBLE_VOICE_META_KEY } from '../ensemble-voice-meta';

let s: GeneratorStudio;
let quiet: jest.SpyInstance[];

/** One line per voice, each an octave or so from the next, long notes. */
const model = (): Record<string, unknown> => ({
  voices: Array.from({ length: 6 }, (_, voiceIndex) => ({
    voiceIndex,
    notes: [0, 4, 8, 12].map((startBeat, i) => ({ pitch: 84 - voiceIndex * 8 + (i % 2), startBeat, durationBeats: 4, velocity: 90 })),
  })),
});

beforeEach(async () => {
  quiet = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined)];
  s = new GeneratorStudio(model);
  const { dbId } = s.put('ensemble');
  s.data[`track:${dbId}:${ENSEMBLE_VOICE_META_KEY}`] = { groupId: dbId, voiceIndex: 0, label: 'melody', role: 'lead' };
  await s.open(EnsembleGeneratorPanel);
});
afterEach(async () => {
  await s.close();
  quiet.forEach((q) => q.mockRestore());
});

async function generate(prompt = 'solemn rising passage'): Promise<void> {
  await s.enter('ensemble-group-prompt', prompt);
  await s.press('ensemble-generate');
}
async function again(): Promise<void> {
  await s.press('ensemble-generate');
  await s.press('ensemble-group-regenerate-confirm-db-1-confirm');
}
const options = (what: string): string[] => [...(s.at(what) as HTMLSelectElement).options].map((o) => o.value);
const inRow = (n: number, id: string): HTMLElement => s.all(`[data-testid="${id}"]`)[n];
const confirmRow = (): Promise<void> => s.press(s.all('[data-testid$="-confirm"]').slice(-1)[0]);
const sounds = (): string[] => s.tracks.map((t) => t.sound);

it('Generate needs words; then every voice has its own line and its own sound', async () => {
  await expect(s.press('ensemble-generate')).rejects.toThrow('cannot be pressed');
  await generate();
  expect(s.asked[0]).toContain('solemn rising passage');
  expect(s.text()).toContain('Ensemble · 5 voices');
  expect(s.tracks).toHaveLength(5);
  expect(s.tracks.every((t) => t.notes.length > 0)).toBe(true);
  expect(new Set(sounds()).size).toBe(5);
  const parts = s.all('[data-testid="sdk-part-label"]').map((e) => e.textContent);
  expect(new Set(parts).size).toBe(5); // each row says which part it is
  expect(parts).not.toContain('ensemble voice');
});

it('Enter in the words generates too', async () => {
  await s.enter('ensemble-group-prompt', 'bright');
  await s.key('ensemble-group-prompt', 'Enter');
  expect(s.tracks).toHaveLength(5);
});

it('a second Generate asks before it replaces the notes', async () => {
  await generate();
  await s.press('ensemble-generate');
  expect(s.text()).toContain('All 5 voices are rewritten');
  const asked = s.asked.length;
  await s.press('ensemble-group-regenerate-confirm-db-1-cancel');
  expect(s.asked).toHaveLength(asked);
  await again();
  expect(s.asked.length).toBeGreaterThan(asked);
});

it('fewer voices means fewer tracks after the next run', async () => {
  await generate();
  await s.enter('ensemble-voice-count', '3');
  await again();
  expect(s.tracks).toHaveLength(3);
  expect(s.text()).toContain('Ensemble · 3 voices');
});

it('the instrumentation decides which styles there are, and both are what is written', async () => {
  const strings = options('ensemble-style');
  await s.enter('ensemble-style', strings[strings.length - 1]);
  await s.enter('ensemble-instrumentation', 'horns');
  expect(options('ensemble-style')).not.toEqual(strings);
  expect(options('ensemble-style')).toContain(s.value('ensemble-style'));
  await generate();
  expect(s.toasts.join()).toContain(`horns · ${s.value('ensemble-style')}`);
  const other = options('ensemble-style').find((o) => o !== s.value('ensemble-style'))!;
  await s.enter('ensemble-style', other);
  await again();
  expect(s.toasts.join()).toContain(`horns · ${other}`);
});

it('the settings are there again when the project is opened again', async () => {
  await s.enter('ensemble-instrumentation', 'winds');
  const style = options('ensemble-style').slice(-1)[0];
  await s.enter('ensemble-style', style);
  await s.enter('ensemble-voice-count', '4');
  await s.press('ensemble-link-sounds');
  await s.open(EnsembleGeneratorPanel);
  expect(['ensemble-instrumentation', 'ensemble-style', 'ensemble-voice-count'].map((id) => s.value(id))).toEqual(['winds', style, '4']);
  expect(s.at('ensemble-link-sounds').title).toContain('Apply All is ON');
});

it('words that name an instrumentation also set the control, so the next change keeps it', async () => {
  await generate('a horn section, 5 voices');
  expect(s.toasts.join()).toContain('· horns ·');
  expect(s.value('ensemble-instrumentation')).toBe('horns');
  await s.enter('ensemble-voice-count', '3');
  await again();
  expect(s.toasts.slice(-1)[0]).toContain('· horns ·');
});

it('🔗 All: one shuffle changes every voice to the same sound; without it only that voice', async () => {
  await generate();
  const before = sounds();
  await s.press(inRow(1, 'sdk-shuffle-button'));
  expect(sounds().filter((x, i) => x !== before[i])).toHaveLength(1);
  expect(s.all('[data-testid="sdk-sync-sound-button"]')).toHaveLength(0);
  await s.press('ensemble-link-sounds');
  await s.press(inRow(1, 'sdk-shuffle-button'));
  expect(new Set(sounds()).size).toBe(1);
  s.tracks[2].sound = 'made in the synth itself';
  await s.press(inRow(2, 'sdk-sync-sound-button'));
  expect(new Set(sounds())).toEqual(new Set(['made in the synth itself']));
});

it('M and S are for all voices', async () => {
  await generate();
  expect(s.heard()).toHaveLength(5); // heard at once
  await s.press(s.all('button[title="Mute group"]')[0]);
  expect(s.heard()).toEqual([]);
  await s.press(s.all('button[title="Mute group"]')[0]);
  expect(s.heard()).toHaveLength(5);
  const other = s.put('drums');
  s.tracks.find((t) => t.id === other.id)!.notes = [{ pitch: 36, startBeat: 0, durationBeats: 1 }];
  await s.press(s.all('button[title="Solo group"]')[0]);
  expect(s.heard()).toHaveLength(5);
  expect(s.heard()).not.toContain('drums');
  await s.press(s.all('button[title="Solo group"]')[0]);
  await s.press(s.all('button[title="Mute group"]')[0]);
  expect(s.heard()).toEqual(['drums']);
});

it('deleting the first voice keeps the words and the settings for the rest', async () => {
  await s.enter('ensemble-instrumentation', 'winds');
  await generate();
  await s.wordsSaved();
  const kept = s.tracks.slice(1).map((t) => t.dbId);
  await s.press(inRow(0, 'sdk-delete-button'));
  await confirmRow();
  expect(s.tracks.map((t) => t.dbId)).toEqual(kept);
  expect(s.text()).toContain('Ensemble · 4 voices');
  expect(['ensemble-group-prompt', 'ensemble-voice-count', 'ensemble-instrumentation'].map((id) => s.value(id))).toEqual(['solemn rising passage', '4', 'winds']);
  expect(Object.keys(s.data).filter((k) => k.includes('db-1:'))).toEqual([]);
});

it('a voice whose data cannot be moved is not deleted, and that is told', async () => {
  await generate();
  s.refuse.add('setSceneData');
  await s.press(inRow(0, 'sdk-delete-button'));
  await confirmRow();
  expect(s.tracks).toHaveLength(5);
  expect(s.toasts.join()).toContain('Failed to delete voice');
});

it('✕ asks, and then removes every voice and its data', async () => {
  await generate();
  await s.press(s.all('button[title="Delete ensemble"]')[0]);
  expect(s.text()).toContain('Removes all 5 voice tracks');
  await s.press('text:Cancel');
  expect(s.tracks).toHaveLength(5);
  await s.press(s.all('button[title="Delete ensemble"]')[0]);
  await s.press('text:Delete');
  expect(s.tracks).toEqual([]);
  expect(Object.keys(s.data).filter((k) => k.startsWith('track:'))).toEqual([]);
});

it('the arrow folds the voices away and keeps the controls', async () => {
  await generate();
  expect(s.all('[data-testid="sdk-track-row"]')).toHaveLength(5);
  await s.press('sdk-group-collapse');
  expect(s.all('[data-testid="sdk-track-row"]')).toHaveLength(0);
  expect(s.at('ensemble-generate')).toBeTruthy();
});

settingsAreKept({
  studio: () => s, Panel: EnsembleGeneratorPanel, one: ['ensemble-style', 'interlock'], other: ['ensemble-instrumentation', 'winds'], generate,
  voices: 'ensemble-voice-count',
});

canBeStopped({ studio: () => s, generate, button: 'ensemble-generate' });
