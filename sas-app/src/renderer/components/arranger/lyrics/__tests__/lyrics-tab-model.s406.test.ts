/**
 * S-406 — the Lyrics tab's pure state: the view guard, the reducer (drafts survive a re-read, leave with their
 * section), the cards (repeat / "Repeat <section>" / instrumental / status), the scenes that need a render, the
 * honest song-writer button, and the patches a gesture sends.
 */
import {
  hintAppended,
  INITIAL_LYRICS_TAB_STATE,
  isSongLyricsView,
  linesOfText,
  lockToggled,
  lyricsCards,
  lyricsTabReducer,
  readToolReply,
  scenesNeedingRender,
  songWriterButton,
  type LyricsTabState,
} from '../lyrics-tab-model';
import type { SongLyricsSectionView, SongLyricsView } from '../../../../../shared/types/song-lyrics.types';

const section = (instanceId: string, sceneId: string, extra: Partial<SongLyricsSectionView> = {}): SongLyricsSectionView => ({
  instanceId,
  sceneId,
  sceneName: sceneId,
  label: instanceId,
  index: 0,
  occurrence: 1,
  startBar: 1,
  bars: 4,
  lines: [],
  locks: [],
  hints: [],
  role: null,
  sameAs: null,
  take: null,
  renderedSig: null,
  voiceTrackDbId: 'voice',
  status: 'empty',
  inDocument: false,
  ...extra,
});

const view = (sections: SongLyricsSectionView[], songWriters: string[] = []): SongLyricsView => ({
  projectId: 'p',
  arrangementId: 'a',
  description: '',
  sections,
  spare: [],
  updatedAt: 1,
  songWriters,
});

const loaded = (v: SongLyricsView): LyricsTabState => lyricsTabReducer(INITIAL_LYRICS_TAB_STATE, { type: 'loaded', view: v });

describe('the view from lyrics_get', () => {
  it('accepts the tool\'s changes and refuses anything else', () => {
    expect(isSongLyricsView(view([section('i1', 'S')]))).toBe(true);
    expect(isSongLyricsView({ ...view([]), sections: [{ instanceId: 'x' }] })).toBe(false);
    expect(isSongLyricsView(null)).toBe(false);
    expect(readToolReply({ success: true, message: 'm', changes: { a: 1 } })).toEqual({ success: true, message: 'm', error: null, changes: { a: 1 } });
    expect(readToolReply('nope')).toMatchObject({ success: false, error: 'no_reply' });
  });
});

describe('the reducer', () => {
  it('a draft survives a re-read while its section is placed, and leaves with it', () => {
    let s = loaded(view([section('i1', 'S'), section('i2', 'S')]));
    s = lyricsTabReducer(s, { type: 'draft', instanceId: 'i1', text: 'new words' });
    s = lyricsTabReducer(s, { type: 'draft', instanceId: 'i2', text: 'other' });
    s = lyricsTabReducer(s, { type: 'loaded', view: view([section('i1', 'S')]) });
    expect(s.drafts).toEqual({ i1: 'new words' });
    s = lyricsTabReducer(s, { type: 'saved', instanceId: 'i1' });
    expect(s.drafts).toEqual({});
  });

  it('a failure is shown once; busy clears on failure', () => {
    let s = lyricsTabReducer(loaded(view([])), { type: 'busy', what: 'song' });
    s = lyricsTabReducer(s, { type: 'failed', error: 'refused' });
    expect([s.busy, s.error]).toEqual([null, 'refused']);
    expect(lyricsTabReducer(s, { type: 'clearError' }).error).toBeNull();
  });
});

describe('the cards', () => {
  it('song order; a repeat shows what it repeats; a later placement of the scene with the role offers "Repeat"; an unsung empty one is instrumental', () => {
    const s = loaded(
      view([
        section('c1', 'C', { label: 'Chorus', role: 'chorus', lines: ['la la'], status: 'written' }),
        section('v1', 'V', { label: 'Verse', voiceTrackDbId: null }),
        section('c2', 'C', { label: 'Chorus (2)', role: 'chorus' }),
        section('c3', 'C', { label: 'Chorus (3)', role: 'chorus', sameAs: 'c1', lines: ['la la'], status: 'written' }),
      ])
    );
    const cards = lyricsCards(s);
    expect(cards.map((c) => c.instanceId)).toEqual(['c1', 'v1', 'c2', 'c3']);
    expect(cards[0]).toMatchObject({ text: 'la la', repeats: null, repeatTarget: null, statusText: 'written', instrumental: false });
    expect(cards[1].instrumental).toBe(true);
    expect(cards[2].repeatTarget).toEqual({ instanceId: 'c1', label: 'Chorus' });
    expect(cards[3]).toMatchObject({ repeats: { instanceId: 'c1', label: 'Chorus' }, repeatTarget: null });
  });

  it('the textarea shows the draft and marks it dirty; locks map per line', () => {
    let s = loaded(view([section('i1', 'S', { lines: ['a', 'b'], locks: [1] })]));
    expect(lyricsCards(s)[0].lines).toEqual([
      { index: 0, text: 'a', locked: false },
      { index: 1, text: 'b', locked: true },
    ]);
    s = lyricsTabReducer(s, { type: 'draft', instanceId: 'i1', text: 'a\nb\nc' });
    expect(lyricsCards(s)[0]).toMatchObject({ text: 'a\nb\nc', dirty: true });
  });

  it('"N scenes need Re-render" counts scenes, not sections', () => {
    const v = view([section('a', 'S1', { status: 'take-stale' }), section('b', 'S1', { status: 'take-stale' }), section('c', 'S2', { status: 'rendered' })]);
    expect(scenesNeedingRender(v)).toBe(1);
    expect(scenesNeedingRender(null)).toBe(0);
  });
});

describe('the song-writer button', () => {
  it('disabled with the honest reason when no write_song_lyrics skill is registered; enabled with one', () => {
    expect(songWriterButton(view([section('i', 'S')]))).toMatchObject({ enabled: false, tool: null });
    expect(songWriterButton(view([section('i', 'S')])).reason).toMatch(/not registered/);
    expect(songWriterButton(view([section('i', 'S')], ['plugin:@x/y:write_song_lyrics']))).toMatchObject({ enabled: true, tool: 'plugin:@x/y:write_song_lyrics' });
    expect(songWriterButton(view([], ['plugin:@x/y:write_song_lyrics'])).enabled).toBe(false);
  });
});

describe('the patches', () => {
  it('lines: one per phrase, trailing blanks dropped; locks toggle sorted; a hint appends a user turn', () => {
    expect(linesOfText('one\r\ntwo\n\n')).toEqual(['one', 'two']);
    expect(linesOfText('')).toEqual([]);
    expect(lockToggled([2], 0)).toEqual([0, 2]);
    expect(lockToggled([0, 2], 2)).toEqual([0]);
    expect(hintAppended([{ role: 'model', text: 'm', at: 1 }], '  darker ', 5)).toEqual([
      { role: 'model', text: 'm', at: 1 },
      { role: 'user', text: 'darker', at: 5 },
    ]);
  });
});
