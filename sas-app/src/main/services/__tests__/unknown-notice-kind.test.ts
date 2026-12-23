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
