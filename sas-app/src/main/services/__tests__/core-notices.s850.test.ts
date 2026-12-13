/**
 * core:notices reconcile (P2, 2026-11-24): the two kinds the core added after S-821 that had no words in the app.
 *   - `settingsLoadFailed` (machine_settings.rs): a startup notice in `system.version`'s `startupNotices`.
 *   - `renderSilent` (render.rs S-850): a render reply's worded `notices`.
 */
import { describe, expect, it } from '@jest/globals';

import {
  engineNoticeBanner,
  isEngineNotice,
  RENDER_SILENT_WARNING,
  renderNoticeWarnings,
} from '../core-playback-notices';

describe('settingsLoadFailed is an engine notice with plain words', () => {
  it('is told with or without a project, as a warning naming the defaults', () => {
    const n = { kind: 'settingsLoadFailed', code: 'SETTINGS_UNAVAILABLE', reason: 'record unreadable' };
    expect(isEngineNotice(n)).toBe(true);
    const b = engineNoticeBanner(n);
    expect(b).not.toBeNull();
    expect(b?.severity).toBe('warning');
    expect(b?.title).toBe('Audio settings not loaded');
    expect(b?.message).toContain('(record unreadable)');
    expect(b?.message).toContain('defaults');
  });

  it('reads without a reason', () => {
    expect(engineNoticeBanner({ kind: 'settingsLoadFailed' })?.message).not.toContain('()');
  });
});

describe('renderSilent becomes a render warning, never a refusal', () => {
  it('names the clip count and the reason', () => {
    expect(renderNoticeWarnings([{ kind: 'renderSilent', sceneId: 's', clipCount: 3, reason: 'missingSourceFiles', why: 'x' }])).toEqual([
      `${RENDER_SILENT_WARNING}: The render is silent although it has 3 audio clips: its audio files couldn't be loaded.`,
    ]);
    expect(renderNoticeWarnings([{ kind: 'renderSilent', clipCount: 1, reason: 'altExcluded' }])[0]).toContain('1 audio clip:');
    expect(renderNoticeWarnings([{ kind: 'renderSilent', clipCount: 2, reason: 'outsideRenderWindow' }])[0]).toContain('outside the rendered length');
    expect(renderNoticeWarnings([{ kind: 'renderSilent', clipCount: 2, reason: 'unknown' }])[0]).toContain('cause is unknown');
  });

  it('skips other kinds and anything that is not a list of objects', () => {
    expect(renderNoticeWarnings(undefined)).toEqual([]);
    expect(renderNoticeWarnings('renderSilent')).toEqual([]);
    expect(renderNoticeWarnings([null, 3, [], { kind: 'somethingNew' }])).toEqual([]);
  });
});
