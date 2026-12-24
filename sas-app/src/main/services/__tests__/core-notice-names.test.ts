/** A missing plug-in is told by the name it had when it was loaded: the slot holds only its class id. */
import type { CoreProjectModel } from '../core-document';
import { coreNoticeNames, openSongLogNames } from '../core-notice-names';
import * as runtime from '../core-document-runtime';
import { applyPlaybackNotice, busPhrase } from '../core-playback-notices';

const EFFECT = 'a'.repeat(32), SYNTH = 'b'.repeat(32), UNKNOWN = 'c'.repeat(32);
const slot = (id: string, type: string, identifier?: string) => ({ id, type, enabled: true, fields: identifier ? { identifier } : {} });
const track = (id: string, chain: unknown[], plugins: Record<string, unknown> = {}, audioClips: unknown[] = []) =>
  ({ id, name: id, chain, audioClips, meta: { 'app.plugins': plugins } });
const model = {
  decks: [{ scenes: [{ id: 's', name: 'Verse',
    tracks: [
      track('Keys', [slot('k1', 'sampler'), slot('k2', 'external', EFFECT)], { k2: { pluginId: 'x', name: 'Big Echo', classId: EFFECT, kind: 'fx' } }),
      track('Lead', [slot('l1', 'external', SYNTH)], { l1: { pluginId: 'y', name: 'Old Synth', classId: SYNTH, kind: 'instrument' } }),
      track('Pad', [slot('p1', 'external', UNKNOWN), slot('p2', 'external', EFFECT.toUpperCase())]),
      track('Vocal', [slot('v1', 'external', UNKNOWN)], {}, [{}]),
    ],
    buses: [{ generatorType: 'drum', chain: [slot('b1', 'external', EFFECT)] }] }] }],
} as unknown as CoreProjectModel;

const names = coreNoticeNames(model);
const said = (slotId: string, ownerId: string) =>
  applyPlaybackNotice([], { kind: 'pluginNotResolved', slotId, ownerId, code: 'notInScanRecord', reason: '' }, names)!;

it('names it from the song, on every track and bus that has it', () => {
  expect(['k2', 'l1', 'p2', 'b1'].map((id) => names.slot(id)?.plugin)).toEqual(['Big Echo', 'Old Synth', 'Big Echo', 'Big Echo']);
});

it('says silent of an instrument and heard without it of an effect, and never shows an id', () => {
  expect(said('k2', 'Keys').toast?.message).toMatch(/^"Big Echo" on "Keys" wasn't found .*passes through without it/);
  expect(said('l1', 'Lead').toast?.message).toMatch(/^"Old Synth" on "Lead" wasn't found .*its track is silent/);
  expect(said('p1', 'Pad').toast?.message).toMatch(/^A plugin on "Pad" wasn't found .*its track is silent/);
  expect(said('v1', 'Vocal').toast?.message).toMatch(/^A plugin on "Vocal" wasn't found .*passes through without it/);
  expect(said('l1', 'Lead').issues[0]?.row).toEqual({ title: 'Plugin missing', message: expect.stringMatching(/^"Old Synth" wasn't found .*: this track is silent\.$/) });
});

it('names a bus by the panel whose tracks go through it, not by its kind', () => {
  const through = (busId: string | null, owner?: unknown) => ({ busId, meta: owner === undefined ? {} : { 'app.owner': owner } });
  const tracks = [through(null, '@signalsandsorcery/drum-generator'), through('x', '@signalsandsorcery/bass-generator'), through('b'), through('b', '@signalsandsorcery/synth-generator')];
  const said = (list: unknown[], generatorType = 'midi') => busPhrase({ tracks: list } as unknown as Parameters<typeof busPhrase>[0], { id: 'b', generatorType });
  expect(said(tracks)).toBe('the Synth bus');
  expect(said(tracks.slice(0, 3))).toBe('the midi bus');
  expect(said([], '')).toBe('a bus');
});

it('says what the scrambled words in the logs were: the song and the plug-ins in it; nothing without a song', () => {
  const open = jest.spyOn(runtime, 'activeCoreDocument');
  open.mockReturnValue({ doc: { project: { ...model, name: 'My Song' } } } as unknown as ReturnType<typeof runtime.activeCoreDocument>);
  expect(openSongLogNames()).toEqual({ 'My Song': 'My Song', [EFFECT]: 'Big Echo', [SYNTH]: 'Old Synth' });
  open.mockReturnValue(null);
  expect(openSongLogNames()).toEqual({});
});
