/**
 * @jest-environment node
 *
 * S-860c (D-860, app:core-notices <- core:notices): `stemPluginUnavailable`, a render through a plugin this computer
 * could not resolve (core #113: a registered stem/edge registered nothing; #114: a cached scene render was not
 * recorded). A warning naming the track (or, for the scene-cache form, the scene) and the missing plugin from the held
 * document, in plain words: no ids, codes or hashes; "a plugin" when the slot's plugin has no name.
 */
import { describe, expect, it } from '@jest/globals';
import { INFORMATIONAL_NOTICE_REASONS, noticeBanner, withStemPluginNames } from '../core-project-notices';
import { ENGINE_NOTICE_KINDS, PLAYBACK_NOTICE_KINDS, isEngineNotice, type CoreNoticeNames, type CoreNoticeSlot } from '../core-playback-notices';
import type { CoreProjectNotice } from '../core-project-state';

const SCENE = '11111111-1111-4111-8111-0000000000d1';
const BASS = 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1';
const SERUM = 'dddddddd-dddd-4ddd-8ddd-0000000000a1';
const DIVA = 'dddddddd-dddd-4ddd-8ddd-0000000000a2';
const NAMELESS = 'dddddddd-dddd-4ddd-8ddd-0000000000a3';
const GONE = 'dddddddd-dddd-4ddd-8ddd-0000000000a4';
const HASHY = 'dddddddd-dddd-4ddd-8ddd-0000000000a5';

const SLOTS: Record<string, CoreNoticeSlot> = {
  [SERUM]: { plugin: 'Serum', type: 'external', owner: '"Bass"' },
  [DIVA]: { plugin: 'Diva', type: 'external', owner: '"Bass"' },
  [NAMELESS]: { plugin: 'Plugin', type: 'external', owner: '"Bass"' },
  [HASHY]: { plugin: '0123456789abcdef0123', type: 'external', owner: '"Bass"' },
};

const names: CoreNoticeNames = {
  track: (id) => (id === BASS ? 'Bass' : null),
  slot: (id) => SLOTS[id] ?? null,
};
const sceneName = (id: string): string | null => (id === SCENE ? 'Verse' : null);

const slot = (slotId: string, code = 'notInScanRecord'): Record<string, unknown> => ({ slotId, ownerId: BASS, code });
const stem = (slots: Record<string, unknown>[], trackId: string = BASS): CoreProjectNotice => ({
  kind: 'stemPluginUnavailable',
  mediaKind: 'stem',
  sceneId: SCENE,
  trackId,
  recipe: 'track',
  slots,
});
const cached = (slots: Record<string, unknown>[], sceneId: string = SCENE): CoreProjectNotice => ({ kind: 'stemPluginUnavailable', cache: 'sceneRender', sceneId, recipe: 'scene', slots });
const told = (n: CoreProjectNotice): { title: string; message: string; severity: string; sticky: boolean } | null => noticeBanner(withStemPluginNames(n, names, sceneName));

function expectPlain(message: string | undefined): void {
  expect(message).toBeDefined();
  for (const leak of [SCENE, BASS, SERUM, DIVA, NAMELESS, GONE, HASHY, '0123456789abcdef', 'notInScanRecord', 'scanRecordAbsent', 'pluginUnavailable', 'stemPluginUnavailable', 'sceneRender', 'slotId', 'ownerId', 'trackId', 'sceneId', 'mediaKind', 'recipe', '—']) {
    expect(message).not.toContain(leak);
  }
}

describe('S-860c: stemPluginUnavailable', () => {
  it('the track form names the track and the plugin', () => {
    const b = told(stem([slot(SERUM)]));
    expect(b).toEqual({
      severity: 'warning',
      title: 'A plugin is missing on this computer',
      message: '"Bass" was rendered without "Serum", which isn\'t available here, so the render wasn\'t saved as up to date. Open the project on a computer with "Serum" to render it fully.',
      sticky: false,
    });
    expectPlain(b?.message);
  });

  it('the scene-cache form names the scene, not a track', () => {
    const b = told(cached([slot(SERUM, 'scanRecordAbsent')]));
    expect(b?.title).toBe('A plugin is missing on this computer');
    expect(b?.message).toBe('The scene "Verse" was rendered without "Serum", which isn\'t available here, so the render wasn\'t kept for reuse. Open the project on a computer with "Serum" to render it fully.');
    expectPlain(b?.message);
  });

  it('several plugins: all named, in plural words, each slot once', () => {
    const b = told(stem([slot(SERUM), slot(DIVA), slot(DIVA)]));
    expect(b?.title).toBe('Plugins are missing on this computer');
    expect(b?.message).toBe('"Bass" was rendered without "Serum" and "Diva", which aren\'t available here, so the render wasn\'t saved as up to date. Open the project on a computer with "Serum" and "Diva" to render it fully.');
  });

  it('falls back to "a plugin" when the slot is not in the document, has no name, or only an id-like name', () => {
    for (const id of [GONE, NAMELESS, HASHY]) {
      const b = told(stem([slot(id)]));
      expect(b?.message).toBe('"Bass" was rendered without a plugin, which isn\'t available here, so the render wasn\'t saved as up to date. Open the project on a computer with that plugin to render it fully.');
      expectPlain(b?.message);
    }
    expect(told(stem([slot(SERUM), slot(GONE)]))?.message).toContain('without "Serum" and another plugin, which aren\'t available here');
    expect(told(stem([slot(SERUM), slot(GONE)]))?.message).toContain('on a computer with those plugins');
    expect(told(stem([slot(GONE), slot(NAMELESS)]))?.message).toContain('without 2 plugins, which aren\'t');
  });

  it('an unknown track or scene: plain words still (the track form names its scene when it can)', () => {
    expect(told(stem([slot(SERUM)], 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000ff'))?.message).toMatch(/^A track in "Verse" was rendered without "Serum"/);
    expect(told({ ...stem([slot(SERUM)], 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000ff'), sceneId: 'nope' })?.message).toMatch(/^A track was rendered without "Serum"/);
    expect(told(cached([slot(SERUM)], 'nope'))?.message).toMatch(/^A scene was rendered without "Serum"/);
    // No document held: nothing is resolved, the words still stand.
    const bare = noticeBanner(withStemPluginNames(stem([slot(SERUM)]), null, () => null));
    expect(bare?.message).toMatch(/^A track was rendered without a plugin, which isn't available here/);
    expectPlain(bare?.message);
    // Not enriched at all (a notice read back without the session): still plain words, counting the slots.
    expect(noticeBanner(stem([slot(SERUM), slot(DIVA)]))?.message).toMatch(/^A track was rendered without 2 plugins, which aren't available here/);
  });

  it('enrichment is idempotent and leaves other kinds alone', () => {
    const once = withStemPluginNames(stem([slot(SERUM)]), names, sceneName);
    expect(once).toMatchObject({ trackName: 'Bass', pluginNames: ['Serum'], unnamedPlugins: 0 });
    expect(withStemPluginNames(once, null, () => null)).toBe(once);
    const other: CoreProjectNotice = { kind: 'importStalled', path: '/x' };
    expect(withStemPluginNames(other, names, sceneName)).toBe(other);
  });

  it('is a banner, not informational, and is routed as a project notice', () => {
    const n = stem([slot(SERUM)]);
    expect(Object.prototype.hasOwnProperty.call(INFORMATIONAL_NOTICE_REASONS, n.kind)).toBe(false);
    expect(isEngineNotice(n)).toBe(false);
    expect(ENGINE_NOTICE_KINDS.has(n.kind) || PLAYBACK_NOTICE_KINDS.has(n.kind)).toBe(false);
  });
});
