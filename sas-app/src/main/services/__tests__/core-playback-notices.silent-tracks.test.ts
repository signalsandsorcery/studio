/**
 * @jest-environment node
 *
 * Windows plays a limited number of tracks with plugins at once, all scenes counted. The engine names each silent one
 * (`pluginChainLoadUnavailable`, code `tooManyPluginTracks`) and says when it plays (`pluginResolved`). The musician
 * gets one notice that counts them, not one for each.
 */
import { describe, expect, it } from '@jest/globals';
import { applyPlaybackNotice, playbackEventsBanner, pruneResolvedIssues, type CoreNoticeNames, type CorePlaybackIssue } from '../core-playback-notices';

const names = (gone: string[] = []): CoreNoticeNames => ({
  track: () => null,
  slot: (id) => (gone.includes(id) ? null : { plugin: 'Synth', type: 'external', owner: `"Track ${id}"` }),
});

const silent = (slotId: string) => ({ kind: 'pluginChainLoadUnavailable', slotId, ownerId: `t${slotId}`, code: 'tooManyPluginTracks' });

function told(ids: string[]): { issues: CorePlaybackIssue[]; toasts: string[] } {
  let issues: CorePlaybackIssue[] = [];
  const toasts: string[] = [];
  for (const id of ids) {
    const step = applyPlaybackNotice(issues, silent(id), names())!;
    issues = step.issues;
    if (step.toast) toasts.push(step.toast.message);
  }
  return { issues, toasts };
}

describe('many tracks with plugins that all play', () => {
  const near = { kind: 'audioNearLimit', code: 'manyPluginTracks', reason: 'a larger audio buffer helps' };

  it('is told as an event with a way out that the app has, and nothing is held', () => {
    const step = applyPlaybackNotice([], near, names())!;
    expect(step.issues).toEqual([]);
    expect(step.toast?.message).toMatch(/may break up\. Freeze some of them.*Renders are not affected\.$/);
    expect(step.toast?.message).not.toMatch(/buffer/);
  });

  it('says nothing for a cause it does not know', () => {
    expect(playbackEventsBanner('audioNearLimit', [{ ...near, code: 'other' }], names())).toBeNull();
  });
});

describe('more tracks with plugins than Windows plays at once', () => {
  it('is one notice that names the first track, counts the others and says what helps', () => {
    const { issues, toasts } = told(['1', '2', '3']);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatch(/^"Synth" on "Track 1" is silent: .*Freeze some.*Renders have every track\.$/);
    expect(issues).toHaveLength(1);
    expect(issues[0].banner.message).toMatch(/^"Synth" on "Track 1" and 2 other tracks with plugins are silent: /);
    expect(issues[0].banner.message).not.toMatch(/internal error/);
  });

  it('counts down as tracks play again, and goes with the last one', () => {
    let { issues } = told(['1', '2']);
    const plays = (slotId: string) => applyPlaybackNotice(issues, { kind: 'pluginResolved', slotId, code: 'pluginChainLoadUnavailable' }, names())!;
    // Another notice of the slot being over changes nothing here.
    expect(applyPlaybackNotice(issues, { kind: 'pluginResolved', slotId: '1', code: 'pluginStateUnreadable' }, names())!.issues).toEqual(issues);
    issues = plays('1').issues;
    expect(issues.map((i) => i.banner.message)).toEqual([expect.stringMatching(/^"Synth" on "Track 2" is silent: /)]);
    expect(plays('2').issues).toEqual([]);
  });

  it('forgets a track that was deleted', () => {
    const { issues } = told(['1', '2']);
    expect(pruneResolvedIssues(issues, names())).toBe(issues);
    expect(pruneResolvedIssues(issues, names(['1']))[0].slotIds).toEqual(['2']);
    expect(pruneResolvedIssues(issues, names(['1', '2']))).toEqual([]);
  });

  it("keeps the engine's other reason in its own words", () => {
    const step = applyPlaybackNotice([], { kind: 'pluginChainLoadUnavailable', slotId: '1', ownerId: 't1' }, names())!;
    expect(step.toast?.message).toMatch(/internal error/);
  });
});
