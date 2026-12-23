import { isEngineNotice, applyPlaybackNotice } from '../core-playback-notices';
import { noticeBanner } from '../core-project-notices';

// The engine adds notice kinds before the app knows them: an unknown one shows nothing and breaks nothing.
describe('a notice kind this app does not know', () => {
  const n = { kind: 'aKindOfLater', why: 'deviceLost', takeToken: '00' };
  it('is no engine notice, no playback issue and no banner', () => {
    expect(isEngineNotice(n)).toBe(false);
    expect(applyPlaybackNotice([], n, null)).toBeNull();
    expect(noticeBanner(n)).toBeNull();
  });
});

describe('a part of the project that could not be read', () => {
  it('says that only the arrangement is held when the song around it can be changed', () => {
    const n = { kind: 'projectInvalid', arrangementId: 'main', path: 'arrangement/main/ops.jsonl' };
    expect(noticeBanner(n)).toMatchObject({ title: 'An arrangement cannot be changed', message: expect.stringContaining('Everything else') });
    expect(noticeBanner({ kind: 'projectInvalid' })).toMatchObject({ title: 'Opened read-only' });
  });
});
