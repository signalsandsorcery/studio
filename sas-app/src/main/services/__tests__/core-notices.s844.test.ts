/** @jest-environment node */
import { describe, expect, it } from '@jest/globals';
import { applyPlaybackNotice, parseRenderPluginNotices, playbackNoticeForCapabilities, renderPluginWarnings } from '../core-playback-notices';
import type { CoreProjectNotice } from '../core-project-state';

const item = { slotId: 'slot', trackId: 'track', count: 2, reason: 'no inputs' };
const set = (items: unknown[]): CoreProjectNotice => ({ kind: 'clipsUnheard', items });
const plugin = (code: string): CoreProjectNotice => ({ kind: 'pluginNotice', slotId: 'slot', ownerId: 'track', code, reason: 'host detail' });

describe('S823 whole-set notices', () => {
  it('replaces the whole set and [] clears only unheard issues', () => {
    const advisory = applyPlaybackNotice([], plugin('inputsRefused'), null)!.issues;
    const first = applyPlaybackNotice(advisory, set([item]), null)!.issues;
    const second = applyPlaybackNotice(first, set([{ ...item, slotId: 'other', trackId: 'second' }]), null)!;
    expect(second.issues.map((i) => i.slotIds[0])).toEqual(['slot', 'other']);
    expect(applyPlaybackNotice(second.issues, set([]), null)!.issues).toEqual(advisory);
    expect(applyPlaybackNotice(first, set([item]), null)!.toast).toBeNull();
    expect(applyPlaybackNotice(first, set([{ ...item, count: 3 }]), null)!.issues[1].total).toBe(3);
  });
  it('legacy/new dual delivery does not tell twice and preserves unrelated compile items', () => {
    const legacy: CoreProjectNotice = { kind: 'notCompiled', items: [{ ...item, what: 'clipsDropped' }] };
    expect(playbackNoticeForCapabilities(legacy, false)).toBe(legacy);
    expect(playbackNoticeForCapabilities(legacy, true)).toBeNull();
    const first = applyPlaybackNotice([], legacy, null)!;
    expect(first.issues).toHaveLength(1);
    const next = applyPlaybackNotice(first.issues, set([item]), null)!;
    expect(next.issues).toHaveLength(1);
    expect(next.issues[0].kind).toBe('clipsUnheard');
    expect(next.toast).toBeNull();
    const other = { what: 'streamed', reason: 'streamed audio' };
    expect(playbackNoticeForCapabilities({ ...legacy, items: [{ ...item, what: 'clipsDropped' }, other] }, true)?.items).toEqual([other]);
  });
});

describe('S844 slot/code advisories', () => {
  it('holds multiple codes per slot and resolves only the named code', () => {
    const a = applyPlaybackNotice([], plugin('inputsRefused'), null)!;
    const b = applyPlaybackNotice(a.issues, plugin('futureCode'), null)!;
    expect(b.issues.map((i) => i.code)).toEqual(['inputsRefused', 'futureCode']);
    expect(applyPlaybackNotice(b.issues, plugin('futureCode'), null)!.toast).toBeNull();
    const resolved = applyPlaybackNotice(b.issues, { kind: 'pluginResolved', slotId: 'slot', code: 'inputsRefused' }, null)!;
    expect(resolved.issues.map((i) => i.code)).toEqual(['futureCode']);
    expect(applyPlaybackNotice(b.issues, { kind: 'pluginResolved', slotId: 'slot', code: 'other' }, null)!.issues).toEqual(b.issues);
    expect(applyPlaybackNotice(b.issues, { kind: 'pluginResolved', slotId: 'slot' }, null)!.issues).toEqual(b.issues);
  });
  it.each(['inputsRefused', 'prepareNoticesUnknown', 'futureCode'])('live and render %s wording never invents silence, load failure or bypass', (code) => {
    const live = applyPlaybackNotice([], plugin(code), null)!.issues[0].banner.message;
    const rendered = renderPluginWarnings(parseRenderPluginNotices([{ ...plugin(code) }]), null);
    expect(rendered).toEqual([`PLUGIN_ADVISORY: ${live}`]);
    expect(live).not.toMatch(/bypass|silent|couldn't be loaded/i);
    if (code === 'inputsRefused') expect(live).toMatch(/plays, but does not accept the audio routed into it/);
    if (code === 'prepareNoticesUnknown') expect(live).toMatch(/could not be verified/);
    if (code === 'futureCode') expect(live).toContain('(futureCode): host detail');
  });
});
