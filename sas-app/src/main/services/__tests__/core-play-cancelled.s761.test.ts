/**
 * @jest-environment node
 *
 * S-761 (sas-engine-core S-716, `l2-package` 980bda46): the app learns the core's two new answers.
 *   1. `PLAY_CANCELLED`: an `arrangement.play` the core held (its stems or its bus FX chains loading) and then
 *      cancelled (the document replaced, the arrangement deleted, another play, a stop, a render lock, the
 *      composition taking the output). arr_play.rs `cancel_held`: `-32603`, `data: {errorCode: "PLAY_CANCELLED",
 *      details: {retryable: true}}`, message `"The arrangement's play was cancelled: <why>; retry"`. Plain words, never
 *      an engine failure: the tool (so the HTTP API and MCP), the pane's Play, engineFailureRemediation. The transport
 *      result is retryable by code; the agent's remediation never retries on its own (red team F3: the cause may be
 *      the user's own Stop).
 *   2. `busFxEditDropped {slotId, kept}` (plugin_capture.rs, S-716 ruling A2) and `arrangementBusFxLoading {items}`
 *      (arr_play.rs, a held play past its bound): one-off events, one banner per burst (red team F1), nothing held,
 *      readable headless on project_get_status `playbackEvents` (D-499; the session half is in core-notices.s563).
 * No engine, no DB, no real user data.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('electron', () => ({ ipcMain: { handle: (): void => undefined, on: (): void => undefined, removeHandler: (): void => undefined } }));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import { engineErrorResult } from '../../../audio-engine/engine-client-core';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import { parseCoreSnapshot, type CoreDocument, type CoreSlot } from '../core-document';
import {
  applyPlaybackNotice,
  noticeNamesOf,
  playbackEventBanner,
  playbackEventsBanner,
  PLAYBACK_EVENT_KINDS,
  PLAYBACK_NOTICE_KINDS,
  type CoreNoticeNames,
} from '../core-playback-notices';
import { noticeBanner, INFORMATIONAL_NOTICE_REASONS } from '../core-project-notices';
import { _setCoreTransportEngineForTests, coreArrangementPlay } from '../core-arrangement-transport';
import { coreIpcFailReply } from '../core-arrangement-ipc';
import { _setCoreArrangementListingForTests, arrangementListing } from '../core-arrangement-doc';
import { activeCoreDocument } from '../core-document-runtime';
import { engineFailureRemediation } from '../next-steps-engine';
import { PLAY_CANCELLED, PLAY_CANCELLED_FIX, PLAY_CANCELLED_MESSAGE } from '../play-cancelled';
import { CORE_TRANSPORT_TOOL_HANDLERS } from '../../tools/core/core-transport-handlers';
import { coreProjectStatus } from '../core-project-session';
import { setCurrentCoreProject, type CoreProjectNotice } from '../core-project-state';
import { defaultSlotName } from '../../tools/lib/resolver-source';
import { coreState, FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeCoreTransport } from './fixtures/core-s522-fake-transport';
import { snapshot, IDS } from './fixtures/core-s3-transcripts';

/** The wire error exactly as arr_play.rs `cancel_held` + wire codes.rs `RpcError::typed` write it. */
function cancelledWire(why: string): { code: number; message: string; data: unknown } {
  return { code: -32603, message: `The arrangement's play was cancelled: ${why}; retry`, data: { errorCode: 'PLAY_CANCELLED', details: { retryable: true } } };
}

/** Every cause the core names (`cancel_held`'s callers at 980bda46). */
const WHYS = [
  'the document was replaced',
  'the arrangement was deleted',
  'another arrangement was cued',
  'arrangement.stop',
  'a render lock was acquired',
  'deck play',
];

afterEach(() => setCurrentCoreProject(null));

describe('S-761: PLAY_CANCELLED on the wire and in the registry', () => {
  it('the bridge keeps the code; the core nests retryable under details, so the flag does not reach the top', () => {
    const r = engineErrorResult<unknown>(cancelledWire('the document was replaced'));
    expect(r).toEqual({
      ok: false,
      error: "The arrangement's play was cancelled: the document was replaced; retry",
      errorCode: PLAY_CANCELLED,
      details: { retryable: true },
    });
  });

  it('engineFailureRemediation: never engine_unreachable, never an automatic retry or next call (red team F3)', () => {
    for (const why of WHYS) {
      const rem = engineFailureRemediation(engineErrorResult<unknown>(cancelledWire(why)));
      expect(rem.category).toBe('concurrent_mutation_rejected');
      expect(rem.retryable).toBe(false);
      expect(rem.reason).toBe(PLAY_CANCELLED_MESSAGE);
      expect(rem.fix).toBe(PLAY_CANCELLED_FIX);
      expect(rem.mcp).toBeUndefined();
      expect(rem.cli).toBeUndefined();
    }
    // The code decides, whatever a later core sends at the top.
    expect(engineFailureRemediation({ ok: false, errorCode: PLAY_CANCELLED, retryable: true }).retryable).toBe(false);
    expect(engineFailureRemediation({ ok: false, errorCode: PLAY_CANCELLED }, { reason: 'Mine.' }).reason).toBe('Mine.');
  });

  it('the words are true for every cause (a Stop too), with no wire code or engine blame', () => {
    expect(PLAY_CANCELLED_MESSAGE).toBe("The arrangement's play was cancelled before it started; play again if you still want it.");
    expect(PLAY_CANCELLED_FIX).toMatch(/^Only if the user still wants/);
    for (const w of [PLAY_CANCELLED_MESSAGE, PLAY_CANCELLED_FIX]) expect(w).not.toMatch(/engine|project changed|PLAY_CANCELLED|_[A-Z]{3,}|\u2014|\bAI\b/);
  });

  it("the pane's Play: a calm notice in the same words (userMessage), the code kept", () => {
    const r = engineErrorResult<unknown>(cancelledWire('another arrangement was cued'));
    expect(coreIpcFailReply({ ok: false, errorCode: PLAY_CANCELLED, error: r.error ?? '', retryable: true })).toEqual({
      ok: false,
      error: "The arrangement's play was cancelled: another arrangement was cued; retry",
      errorCode: PLAY_CANCELLED,
      userMessage: PLAY_CANCELLED_MESSAGE,
    });
  });
});

describe('S-761: arrangement_play on core (the tool, the HTTP API, MCP)', () => {
  const ARR = '77777777-7777-4777-8777-777777777777';
  let why = 'the document was replaced';

  class CancellingTransport extends FakeCoreTransport {
    async arrangementPlay(opts: { fromSeconds?: number; arrangementId?: string }): Promise<BridgeResult<unknown>> {
      this.calls.push({ method: 'arrangement.play', params: { ...opts } });
      return engineErrorResult<unknown>(cancelledWire(why));
    }
  }
  let fake: CancellingTransport;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    installFakeCore(new FakeCore());
    _setCoreArrangementListingForTests(() => [arrangementListing(ARR)]);
    fake = new CancellingTransport(() => activeCoreDocument()?.doc ?? null);
    fake.arrangements.add(ARR);
    _setCoreTransportEngineForTests(fake);
  });

  afterEach(() => {
    _setCoreTransportEngineForTests(null);
    _setCoreArrangementListingForTests(null);
    uninstallFakeCore();
    jest.restoreAllMocks();
  });

  it('coreArrangementPlay: retryable by code', async () => {
    const r = await coreArrangementPlay(ARR);
    expect(r).toMatchObject({ ok: false, errorCode: PLAY_CANCELLED, retryable: true });
  });

  it.each(WHYS)('cancelled because %s: plain words, the core message beside them, no automatic retry', async (w) => {
    why = w;
    const out = await CORE_TRANSPORT_TOOL_HANDLERS.arrangement_play({});
    expect(out.success).toBe(false);
    expect(out.message).toBe(PLAY_CANCELLED_MESSAGE);
    expect(out.error).toBe(PLAY_CANCELLED);
    expect(out.remediation).toEqual({ category: 'concurrent_mutation_rejected', retryable: false, reason: PLAY_CANCELLED_MESSAGE, fix: PLAY_CANCELLED_FIX });
    expect(out.remediation?.category).not.toBe('engine_unreachable');
    expect(out.changes).toEqual({ coreErrorCode: PLAY_CANCELLED, cancelled: true, coreMessage: `The arrangement's play was cancelled: ${w}; retry` });
    expect(fake.calls.filter((c) => c.method === 'arrangement.play')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The two notices
// ---------------------------------------------------------------------------------------------------------------

const RC20_SLOT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const VERB_SLOT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
const UNKNOWN_SLOT = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee9';
const RC20_ID = 'VST3-RC-20 Retro Color-8a3f1c2d-5d1e0b7a';
const VERB_ID = 'VST3-ValhallaRoom-1b2c3d4e-6f7a8b9c';

/** The fixture document, its Verse drum bus holding RC-20 and ValhallaRoom. */
function doc(): CoreDocument {
  const r = parseCoreSnapshot(snapshot({ seq: 3 }), 0);
  if (!r.ok) throw new Error(r.why);
  const bus = r.value.project.decks[0].scenes[0].buses[0];
  const chain: CoreSlot[] = [
    { type: 'external', id: RC20_SLOT, enabled: true, fields: { identifier: RC20_ID } },
    { type: 'external', id: VERB_SLOT, enabled: true, fields: { identifier: VERB_ID } },
  ];
  bus.chain.push(...chain);
  return r.value;
}

function names(): CoreNoticeNames {
  return noticeNamesOf(doc().project, (s) => defaultSlotName(s));
}

const dropped = (kept: unknown, slotId: string = RC20_SLOT): CoreProjectNotice => ({ kind: 'busFxEditDropped', slotId, kept, flagged: true });
const loading = (...slotIds: string[]): CoreProjectNotice => ({
  kind: 'arrangementBusFxLoading',
  items: slotIds.map((slotId) => ({ what: 'arrangementBusFx', slotId })),
  flagged: true,
});

function noIds(text: string): void {
  for (const id of [RC20_SLOT, VERB_SLOT, UNKNOWN_SLOT, RC20_ID, VERB_ID, IDS.verse, IDS.drumBus]) expect(text).not.toContain(id);
  expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/i);
  expect(text).not.toMatch(/slotId|composition|flagged|_[A-Z]{3,}|\u2014/);
}

describe('S-761: busFxEditDropped', () => {
  it('kept by the scenes (also sent with nothing playing, red team F2): names the effect and its bus, never "the scenes are playing"', () => {
    const b = playbackEventBanner(dropped('composition'), names());
    expect(b).toEqual({
      severity: 'warning',
      title: 'Bus effect edit not kept',
      message:
        '"RC-20 Retro Color" on the drum bus in "Verse" was edited in two places at once (in the scenes and in the arrangement). The scenes\' edit was kept (the arrangement is not playing); the arrangement\'s edit was dropped. Both now have the kept settings.',
      sticky: false,
    });
    noIds(b?.message ?? '');
    expect(b?.message).not.toMatch(/scenes are playing/);
  });

  it('kept by the arrangement (it owns the output)', () => {
    expect(playbackEventBanner(dropped('arrangement'), names())?.message).toBe(
      '"RC-20 Retro Color" on the drum bus in "Verse" was edited in two places at once (in the scenes and in the arrangement). The arrangement\'s edit was kept because the arrangement is playing; the scenes\' edit was dropped. Both now have the kept settings.'
    );
  });

  it('an unknown slot or side: still plain words', () => {
    const b = playbackEventBanner(dropped('somethingNew', UNKNOWN_SLOT), names());
    expect(b?.message).toBe('A bus effect was edited in two places at once (in the scenes and in the arrangement). One edit was kept and the other was dropped. Both now have the kept settings.');
    noIds(b?.message ?? '');
    expect(playbackEventBanner(dropped('composition'), null)?.message).toMatch(/^A bus effect was edited/);
  });

  it('a burst: ONE banner, the first effect named and the rest counted (red team F1)', () => {
    const burst = [dropped('composition'), dropped('composition', VERB_SLOT), dropped('composition', VERB_SLOT)];
    expect(playbackEventsBanner('busFxEditDropped', burst, names())).toEqual({
      severity: 'warning',
      title: 'Bus effect edits not kept',
      message:
        '"RC-20 Retro Color" on the drum bus in "Verse" and 1 more bus effect were edited in two places at once (in the scenes and in the arrangement). The scenes\' edits were kept (the arrangement is not playing); the arrangement\'s edits were dropped. Each effect now has the kept settings in both places.',
      sticky: false,
    });
    // More arrived than were kept for words: counted all the same.
    expect(playbackEventsBanner('busFxEditDropped', burst.slice(0, 1), names(), 64)?.message).toMatch(/^"RC-20 Retro Color" on the drum bus in "Verse" and 63 more bus effects were edited/);
    // Both sides won in one burst (the output moved mid-burst): no false cause.
    expect(playbackEventsBanner('busFxEditDropped', [dropped('composition'), dropped('arrangement', VERB_SLOT)], names())?.message).toMatch(
      /were edited in two places at once \(in the scenes and in the arrangement\)\. For each, one edit was kept and the other was dropped\./
    );
    expect(playbackEventsBanner('busFxEditDropped', [], names())).toBeNull();
    expect(playbackEventsBanner('pluginNotResolved', [dropped('composition')], names())).toBeNull();
  });

  it('one notice alone through applyPlaybackNotice: told, nothing held', () => {
    const a = applyPlaybackNotice([], dropped('composition'), names());
    expect(a?.issues).toEqual([]);
    expect(a?.toast?.title).toBe('Bus effect edit not kept');
    const b = applyPlaybackNotice(a?.issues ?? [], dropped('composition'), names());
    expect(b?.toast?.title).toBe('Bus effect edit not kept');
  });
});

describe('S-761: arrangementBusFxLoading', () => {
  it('one effect: its bus is silent until it is ready', () => {
    const b = playbackEventBanner(loading(RC20_SLOT), names());
    expect(b).toEqual({
      severity: 'warning',
      title: 'Bus effects still loading',
      message: 'This arrangement\'s bus effect "RC-20 Retro Color" on the drum bus in "Verse" is still loading, so its bus plays silent until it is ready.',
      sticky: false,
    });
  });

  it('two effects: listed; none named: counted; none at all: nothing told', () => {
    expect(playbackEventBanner(loading(RC20_SLOT, VERB_SLOT), names())?.message).toBe(
      'This arrangement\'s bus effects ("RC-20 Retro Color" on the drum bus in "Verse" and "ValhallaRoom" on the drum bus in "Verse") are still loading, so their buses play silent until they are ready.'
    );
    const unnamed = playbackEventBanner(loading(RC20_SLOT, VERB_SLOT), null);
    expect(unnamed?.message).toBe("This arrangement's 2 bus effects are still loading, so their buses play silent until they are ready.");
    noIds(unnamed?.message ?? '');
    expect(playbackEventBanner(loading(), names())).toBeNull();
    expect(applyPlaybackNotice([], loading(), names())).toEqual({ issues: [], toast: null });
  });

  it('a burst: the effects of every notice in one banner, without repeats', () => {
    expect(playbackEventsBanner('arrangementBusFxLoading', [loading(RC20_SLOT), loading(VERB_SLOT, RC20_SLOT)], names())?.message).toBe(
      'This arrangement\'s bus effects ("RC-20 Retro Color" on the drum bus in "Verse" and "ValhallaRoom" on the drum bus in "Verse") are still loading, so their buses play silent until they are ready.'
    );
  });

  it('nothing held (the core sends no "ready")', () => {
    const a = applyPlaybackNotice([], loading(RC20_SLOT), names());
    expect(a).toEqual({ issues: [], toast: playbackEventBanner(loading(RC20_SLOT), names()) });
  });
});

describe('S-761: the registry and a headless read (D-499)', () => {
  it('both kinds are playback events, never informational, never the project words', () => {
    for (const k of ['busFxEditDropped', 'arrangementBusFxLoading']) {
      expect(PLAYBACK_NOTICE_KINDS.has(k)).toBe(true);
      expect(PLAYBACK_EVENT_KINDS.has(k)).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(INFORMATIONAL_NOTICE_REASONS, k)).toBe(false);
      expect(noticeBanner({ kind: k })).toBeNull();
    }
    expect(playbackEventBanner({ kind: 'pluginNotResolved', slotId: RC20_SLOT }, names())).toBeNull();
  });

  it('project_get_status: the last burst of each kind in playbackEvents; never among the notices', () => {
    const banner = playbackEventBanner(dropped('composition'), null);
    if (!banner) throw new Error('no words');
    const status = coreProjectStatus(
      coreState({ playbackEvents: [{ kind: 'busFxEditDropped', count: 64, banner, last: dropped('composition'), at: '2026-11-20T12:00:00.000Z' }] })
    );
    expect(status.playbackEvents).toEqual([{ kind: 'busFxEditDropped', count: 64, at: '2026-11-20T12:00:00.000Z', banner, last: dropped('composition') }]);
    expect(status.notices).toEqual([]);
    expect(status.playback).toEqual({ summary: null, issues: [] });
    expect(coreProjectStatus(coreState()).playbackEvents).toEqual([]);
  });
});
