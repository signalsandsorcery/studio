/**
 * Cross-platform missing-plugin notices: a macOS Audio Unit (`format: 'au'`)
 * opened on Windows or Linux must explain that it is kept intact for macOS,
 * never instruct the user to install it on a non-Mac OS.
 */
import { describe, expect, it } from '@jest/globals';
import { applyPlaybackNotice, noticeNamesOf, type CoreNoticeNames } from '../core-playback-notices';
import type { CoreProjectModel } from '../core-document';

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    return fn();
  } finally {
    if (desc) Object.defineProperty(process, 'platform', desc);
  }
}

function names(format: string, instrument: boolean): CoreNoticeNames {
  return {
    track: (id) => (id === 't1' ? 'Lead' : null),
    slot: (id) => (id === 's1' ? { plugin: 'AUSampleDelay', type: 'external', owner: '"Lead"', instrument, format } : null),
  };
}

describe('missing Audio Unit notices across platforms', () => {
  it.each(['win32', 'linux'] as const)('explains macOS Audio Unit is kept intact on %s (FX bypassed)', (platform) => {
    const { issues: [issue] } = withPlatform(platform, () =>
      applyPlaybackNotice(
        [],
        { kind: 'pluginNotResolved', slotId: 's1', ownerId: 't1', code: 'notInScanRecord' },
        names('au', false),
      )!,
    );
    expect(issue.banner.title).toBe('Plugin missing');
    expect(issue.banner.message).toContain('is a macOS Audio Unit and cannot run on');
    expect(issue.banner.message).toContain('it is bypassed: the sound passes through without it');
    expect(issue.banner.message).toContain('Its settings are kept intact in the project; open it on a Mac to hear it again.');
    expect(issue.banner.message).not.toContain('Install it and start Studio again');
    expect(issue.row?.message).toContain('is a macOS Audio Unit');
    expect(issue.row?.message).toContain('this track is heard without it');
  });

  it('silences instrument tracks for a macOS Audio Unit on Windows', () => {
    const { issues: [issue] } = withPlatform('win32', () =>
      applyPlaybackNotice(
        [],
        { kind: 'pluginNotResolved', slotId: 's1', ownerId: 't1', code: 'notInScanRecord' },
        names('au', true),
      )!,
    );
    expect(issue.banner.message).toContain('its track is silent');
    expect(issue.row?.message).toContain('this track is silent');
    expect(issue.banner.message).not.toContain('Install it and start Studio again');
  });

  it('keeps install wording for AU on macOS and VST3 on Windows', () => {
    const { issues: [auMac] } = withPlatform('darwin', () =>
      applyPlaybackNotice(
        [],
        { kind: 'pluginNotResolved', slotId: 's1', ownerId: 't1', code: 'notInScanRecord' },
        names('au', false),
      )!,
    );
    expect(auMac.banner.message).toContain('Install it and start Studio again to bring it back.');

    const { issues: [vstWin] } = withPlatform('win32', () =>
      applyPlaybackNotice(
        [],
        { kind: 'pluginNotResolved', slotId: 's1', ownerId: 't1', code: 'notInScanRecord' },
        names('vst3', false),
      )!,
    );
    expect(vstWin.banner.message).toContain('Install it and start Studio again to bring it back.');
  });

  it('reads format from CoreSlot.fields in noticeNamesOf', () => {
    const model = {
      decks: [{
        scenes: [{
          name: 'Verse',
          tracks: [{
            id: 't1',
            name: 'Pad',
            chain: [{ id: 's1', type: 'external', enabled: true, fields: { format: 'au', identifier: 'aufx-1' } }],
          }],
          buses: [{
            id: 'b1',
            generatorType: 'synth',
            chain: [{ id: 's2', type: 'external', enabled: true, fields: { format: 'vst3', identifier: 'abc' } }],
          }],
        }],
      }],
    } as unknown as CoreProjectModel;
    const map = noticeNamesOf(model, (s) => String(s.fields.identifier ?? 'plugin'));
    expect(map.slot('s1')?.format).toBe('au');
    expect(map.slot('s2')?.format).toBe('vst3');
  });
});
