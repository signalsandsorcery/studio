/** What export_audio answers on Web when there is no file. The file itself is tests/e2e-web/scene-export.spec.ts. */
import { runExportTool, type ExportToolHost } from '../browserExportTool';
import type { BrowserPluginTrack } from '../browserPluginState';
import type { BrowserSceneRecord } from '../browserProjectPersistence';

const scene = (id: string, name: string) => ({ id, name, bars: 4 }) as BrowserSceneRecord;
const lost = { id: 't1', name: 'Vocals', contentType: 'audio', meta: { sample: { name: 'gone.wav' } } } as unknown as BrowserPluginTrack;
const host = (tracks: BrowserPluginTrack[] = [lost]): ExportToolHost => ({
  settled: async () => undefined,
  read: (id) => ({ scene: scene(id, id), tracks, bpm: 120 }),
  scenes: () => ({ active: 'a', all: [{ id: 'a', name: 'Verse' }, { id: 'b', name: 'Chorus one' }, { id: 'c', name: 'Chorus two' }] }),
});
beforeAll(() => { Object.assign(globalThis, { OfflineAudioContext: class { decodeAudioData = async () => { throw new Error('no sound in it'); }; } }); });

it('names the track that could not be made', async () => {
  expect(await runExportTool(host(), { output: 'x.wav' })).toMatchObject({
    success: false, error: 'export_failed', message: expect.stringMatching(/^Vocals: ./) as string, changes: { trackId: 't1', trackName: 'Vocals' },
  });
});
it.each([
  ['no file name', {}, 'missing_output', 'output'],
  ['a folder only', { output: '~/Desktop/' }, 'missing_output', 'output'],
  ['a scene that is not there', { output: 'x', sceneName: 'Bridge' }, 'scene_not_found', 'Bridge'],
  ['words for two scenes', { output: 'x', sceneName: 'chorus' }, 'clarification_needed', 'Chorus one (b), Chorus two (c)'],
  ['a wrong list', { output: 'x', excludeTrackIds: 't1' }, 'bad_exclude', 'list'],
  ['an unknown track', { output: 'x', excludeTrackIds: ['t9'] }, 'export_failed', 't9'],
  ['every track left out', { output: 'x', excludeTrackIds: ['t1'] }, 'export_failed', 'at least one'],
])('refuses %s', async (_, params, error, words) => {
  expect(await runExportTool(host(), params)).toMatchObject({ success: false, error, message: expect.stringContaining(words) as string });
});
it('refuses when no scene is open', async () => {
  expect(await runExportTool({ ...host(), scenes: () => ({ active: null, all: [] }) }, { output: 'x' })).toMatchObject({ success: false, error: 'no_scene' });
});
