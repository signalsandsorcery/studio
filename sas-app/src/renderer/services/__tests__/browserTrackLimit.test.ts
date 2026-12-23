import { BrowserPluginStateStore, MAX_TRACKS_PER_PANEL } from '../browserPluginState';
import { DEFAULT_MAX_TRACKS_PER_PLUGIN } from '../../../main/services/plugin-registry';

it('a panel holds as many tracks in one scene as on Desktop, and a refusal adds nothing', () => {
  expect(MAX_TRACKS_PER_PANEL).toBe(DEFAULT_MAX_TRACKS_PER_PLUGIN);
  localStorage.clear();
  const store = new BrowserPluginStateStore();
  const add = (plugin = 'bass', scene = 'scene-1'): { id: string } =>
    store.invoke(plugin, 'createTrack', [{ name: 'T' }], scene).result as { id: string };
  let last = add();
  for (let i = 1; i < MAX_TRACKS_PER_PANEL; i++) last = add();
  const refusal = expect.objectContaining({ code: 'TRACK_LIMIT_EXCEEDED', details: { pluginId: 'bass', maxTracks: 16 } });
  expect(() => add()).toThrow(refusal);
  expect(() => store.invoke('bass', 'duplicateTrack', [last.id], 'scene-1')).toThrow(refusal);
  expect(store.listAllTracks()).toHaveLength(MAX_TRACKS_PER_PANEL);
  add('bass', 'scene-2');
  add('drum');
  store.invoke('bass', 'deleteTrack', [last.id], 'scene-1');
  expect(add().id).toBeTruthy();
});

it.each(['midi', 'sample'])('audio placed on a %s track makes it an audio track, saved', contentType => {
  localStorage.clear();
  const store = new BrowserPluginStateStore();
  const { id } = store.invoke('bass', 'createTrack', [{ name: 'T', contentType, meta: { sample: { filename: 'old.wav' } } }], 'scene-1').result as { id: string };
  store.invoke('bass', 'updateTrack', [id, { contentType: 'audio', meta: { audio: { sha256: 'a' }, sample: undefined } }], 'scene-1');
  const [saved] = new BrowserPluginStateStore().listAllTracks();
  expect(saved).toMatchObject({ id, contentType: 'audio', meta: { audio: { sha256: 'a' } } });
  expect(saved.meta?.sample).toBeUndefined();
});
