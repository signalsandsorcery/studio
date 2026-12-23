/** The arpeggio's row as a musician uses it: the whole panel on a stand-in studio. */
import { GeneratorStudio } from '../../../sas-plugin-sdk/test-support/generator-studio';
import { settingsAreKept } from '../../../sas-plugin-sdk/test-support/settings-kept';
import { ArpGeneratorPanel } from '../../ArpGeneratorPanel';
import { ARP_VOICE_META_KEY } from '../arp-voice-meta';

let s: GeneratorStudio;
let quiet: jest.SpyInstance[];

beforeEach(async () => {
  quiet = [jest.spyOn(console, 'log').mockImplementation(() => undefined), jest.spyOn(console, 'warn').mockImplementation(() => undefined)];
  s = new GeneratorStudio(() => ({ steps: [0, 1, 2, 1].map((tone) => ({ tone, octave: 0, velocity: 96 })) }));
  const { dbId } = s.put('arp');
  s.data[`track:${dbId}:${ARP_VOICE_META_KEY}`] = { groupId: dbId, voiceIndex: 0, label: 'low' };
  await s.open(ArpGeneratorPanel);
});
afterEach(async () => {
  await s.close();
  quiet.forEach((q) => q.mockRestore());
});

async function generate(prompt = 'rolling'): Promise<void> {
  await s.enter('arp-group-prompt', prompt);
  await s.press('arp-generate');
}

it('the number of voices and the rate are what is played', async () => {
  await s.enter('arp-voice-count', '3');
  await s.enter('arp-rate', '1/4');
  await generate();
  expect(s.tracks).toHaveLength(3);
  const starts = [...new Set(s.tracks.flatMap((t) => t.notes.map((n) => n.startBeat)))];
  expect(starts.length).toBeGreaterThan(1);
  expect(starts.every((b) => Number.isInteger(b))).toBe(true);
});

it('🔗 is on after a run and when the project is opened again', async () => {
  await s.press('arp-link-sounds');
  const on = s.at('arp-link-sounds').className;
  await generate();
  expect(new Set(s.tracks.map((t) => t.sound)).size).toBe(1);
  await s.open(ArpGeneratorPanel);
  expect(s.at('arp-link-sounds').className).toBe(on);
});

settingsAreKept({
  studio: () => s, Panel: ArpGeneratorPanel, one: ['arp-rate', '1/4'], other: ['arp-split', 'horizontal'], generate,
  voices: 'arp-voice-count',
});
