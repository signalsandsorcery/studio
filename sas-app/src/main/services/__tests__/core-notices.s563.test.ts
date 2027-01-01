/**
 * @jest-environment node
 *
 * S-563 (the D-468 edge app:core-notices <- core:notices): the 35 notice kinds the core (`l2-package` 2d1245d) sends
 * that the app showed nothing for, each with a fake event in the core's own shape (play.rs `notice_json` /
 * `device_notice` / `error`, writer.rs, manifest.rs, park.rs, control.rs, fd.rs, live_chains.rs, recording.rs):
 *   - every kind has words (a toast or a held playback issue) or is ruled informational with a reason;
 *   - the noisy ones are rate-limited (one issue per aggregate, told once; memoryPressure once per cooldown);
 *   - the engine's own notices are told with no project open, once per engine run, and the ones heard before the
 *     session listened (the launch handshake's startupNotices, the forwarder's) are told when it attaches.
 * The fake core is the S-533 transcript (no engine, no DB, no real user data). D-418: only core paths change.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import type { BridgeResult } from '../../../audio-engine/bridge-interface';
import {
  applyPlaybackNotice,
  engineNoticeBanner,
  engineNoticeKey,
  isEngineNotice,
  noticeNamesOf,
  playbackSummary,
  ENGINE_NOTICE_COOLDOWN_MS,
  ENGINE_NOTICE_KINDS,
  PLAYBACK_NOTICE_KINDS,
  RUNTIME_NOTICE_KINDS,
  type CoreNoticeNames,
  type CorePlaybackIssue,
} from '../core-playback-notices';
import { INFORMATIONAL_NOTICE_REASONS, noticeBanner, READ_ONLY_NOTICE_KINDS, stickyBanner, type CoreProjectBanner } from '../core-project-notices';
import { defaultSlotName } from '../../tools/lib/resolver-source';
import { LibraryIndex } from '../../library/library-index';
import { makeCoreProjectClient, type CoreProjectEngine } from '../core-project-client';
import {
  _resetCoreProjectSessionForTests,
  coreProjectStatus,
  flushCorePlaybackEvents,
  openCoreProject,
  PLAYBACK_EVENT_BURST_MS,
  setCoreProjectSessionDeps,
  type CoreProjectSessionDeps,
  type CoreSessionToast,
} from '../core-project-session';
import {
  getCurrentCoreProject,
  holdCoreStartupNotices,
  holdEngineNotice,
  holdForwardedEngineNotice,
  MAX_HELD_ENGINE_NOTICES,
  noteCoreEngineStarting,
  setCurrentCoreProject,
  takeHeldEngineNotices,
  type CoreProjectNotice,
} from '../core-project-state';
import { parseCoreSnapshot } from '../core-document';

const MB = 1024 * 1024;
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const MEMORY_PRESSURE_TITLE = process.platform === 'darwin' ? 'Your Mac is low on memory' : 'Your system is low on memory';

type Ev = { name: string; params: Record<string, unknown> };
type Step = { method: string; events?: Ev[]; reply: BridgeResult<unknown> };
const ok = (data: unknown): BridgeResult<unknown> => ({ ok: true, data });

const SLOT = 'dddddddd-dddd-4ddd-8ddd-0000000000a1';
const SAMPLER = 'dddddddd-dddd-4ddd-8ddd-0000000000a2';
const BASS = 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1';
const DRUMS = 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b2';
const PID = '0f0e0d0c-0b0a-4909-8807-0000000000c1';

function model(withSlot: boolean): Record<string, unknown> {
  const track = (id: string, name: string, chain: unknown[]): Record<string, unknown> => ({
    id,
    name,
    role: null,
    busId: null,
    levelDb: 0,
    pan: 0,
    muted: false,
    soloed: false,
    clipId: `${id.slice(0, -2)}cc`,
    chain,
    audioClips: [],
    meta: {},
    data: {},
  });
  return {
    id: PID,
    name: 'Song',
    tempo: 96,
    meter: { num: 4, den: 4 },
    meta: {},
    data: {},
    decks: [
      {
        id: 'loop-a',
        vcaDb: 0,
        scenes: [
          {
            id: '11111111-1111-4111-8111-0000000000d1',
            name: 'Verse',
            lengthBars: 4,
            meter: { num: 4, den: 4 },
            levelDb: 0,
            muted: false,
            buses: [],
            tracks: [
              track(BASS, 'Bass', withSlot ? [{ type: 'external', id: SLOT, enabled: true, format: 'vst3', identifier: 'VST3-Diva-1a2b3c4d-5e6f7a8b', stateRef: null }] : []),
              track(DRUMS, 'Drums', [{ type: 'sampler', id: SAMPLER, enabled: true, zones: [] }]),
            ],
            meta: {},
            chords: { locked: false, seed: 0, segments: [] },
            key: null,
            kind: { type: 'scene' },
            data: {},
          },
        ],
      },
    ],
  };
}

class TranscriptEngine implements CoreProjectEngine {
  emit: (e: Ev) => void = () => undefined;
  constructor(private readonly steps: Step[]) {}
  private async answer(method: string): Promise<BridgeResult<unknown>> {
    const next = this.steps.shift();
    if (!next) throw new Error(`unexpected call ${method}`);
    if (next.method !== method) throw new Error(`expected ${next.method}, got ${method}`);
    for (const e of next.events ?? []) this.emit(e);
    return next.reply;
  }
  transportStop(): Promise<BridgeResult<unknown>> {
    return this.answer('transport.stop');
  }
  coreProjectOpen(): Promise<BridgeResult<unknown>> {
    return this.answer('project.open');
  }
  coreProjectNew(): Promise<BridgeResult<unknown>> {
    return this.answer('project.new');
  }
  coreProjectSave(): Promise<BridgeResult<unknown>> {
    return this.answer('project.save');
  }
  coreProjectSaveAs(): Promise<BridgeResult<unknown>> {
    return this.answer('project.saveAs');
  }
  coreProjectClose(): Promise<BridgeResult<unknown>> {
    return this.answer('project.close');
  }
  coreProjectSnapshot(): Promise<BridgeResult<unknown>> {
    return this.answer('project.snapshot');
  }
}

function writePackage(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  const project = Buffer.from(JSON.stringify({ id: PID, name: 'Song', tempo: 96 }));
  fs.writeFileSync(path.join(dir, 'project.json'), project);
  const manifest = {
    schema: 'sas-project/1',
    formatVersion: 6,
    generation: 3,
    savedAt: '2026-11-05T10:00:00Z',
    appVersion: '',
    coreVersion: 'test',
    files: { 'project.json': { sha256: createHash('sha256').update(project).digest('hex'), size: project.length } },
    logs: {},
    audio: {},
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}


function names(): CoreNoticeNames {
  const parsed = parseCoreSnapshot({ seq: 4, committed: { generation: 3, lastSeq: 4 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 }, session: {}, stale: {}, project: model(true) }, 0);
  if (!parsed.ok) throw new Error('fixture');
  return noticeNamesOf(parsed.value.project, (s) => defaultSlotName(s));
}

/** The 35 kinds the D-468 extractor listed with no words (S-563 brief), plus the two it cannot see (variable kinds). */
const MISSING = [
  'arrangementJournalLate', 'audioCollected', 'audioCollecting', 'audioOverBudget', 'audioUnavailable', 'audioUndecodable',
  'blobCorrupt', 'builtInFxStripped', 'compileFailed', 'deckClonesStripped', 'deviceRefused', 'fdLimitLow',
  'formatUpgradeRefused', 'handbackStateLate', 'importStalled', 'mediaIndexRefused', 'memoryPressure', 'memoryPressureLevel',
  'mlockRefused', 'nonFiniteSamples', 'notCompiled', 'pluginChainRebuildFailed', 'pressureUnreadable', 'publishFailed',
  'sessionNewer', 'takeFinalizeFailed', 'takeJournalBadLine', 'takeJournalUnreadable', 'takeLost', 'takeRecovered',
  'takeRecoveryFailed', 'takeUnreachable', 'takeUnrecoverable', 'trashUnreadable', 'zoneTooLarge',
];

/** One fake event per kind, in the core's shape at l2-package (field names as the Rust json! literals write them). */
const FAKE: Record<string, CoreProjectNotice> = {
  arrangementJournalLate: { kind: 'arrangementJournalLate', arrangementId: 'arr-1', waitedMs: 5000 },
  audioCollecting: { kind: 'audioCollecting', sha: SHA_A, path: '/Users/x/Samples/Long Pad.wav', bytes: 300 * MB },
  audioCollected: { kind: 'audioCollected', sha: SHA_A, path: `/p/Song.sasproject/audio/${SHA_A}.wav` },
  audioOverBudget: { kind: 'audioOverBudget', unwiredBytes: 10 * MB, budget: 512 * MB },
  audioUnavailable: { kind: 'audioUnavailable', sha: SHA_A, path: '/Volumes/Ext/kick.wav', error: 'NotFound' },
  audioUndecodable: { kind: 'audioUndecodable', sha: SHA_A, path: '/x/odd.wav', error: 'Unsupported' },
  blobCorrupt: { kind: 'blobCorrupt', sha: SHA_A, path: `/p/Song.sasproject/audio/${SHA_A}.wav` },
  builtInFxStripped: { kind: 'builtInFxStripped', count: 2, slotIds: ['s1', 's2'], seq: 9 },
  compileFailed: { kind: 'compileFailed', errorCode: 'UNKNOWN_SCENE', why: 'unknown scene 1234' },
  deckClonesStripped: { kind: 'deckClonesStripped', count: 1, sceneIds: ['c1'], seq: 10 },
  deviceRefused: { kind: 'deviceRefused', device: 'default', reason: 'belowFloor', why: 'period below the floor', fallback: 'dummy', periodNs: 1, floorNs: 2 },
  fdLimitLow: { kind: 'fdLimitLow', softLimit: 256, hardLimit: null, fdBudget: 590, clientCap: 1, maxClients: 32 },
  formatUpgradeRefused: { kind: 'formatUpgradeRefused', from: 1, why: 'a line in arrangement/ops.jsonl' },
  handbackStateLate: { kind: 'handbackStateLate', chainKey: 7, slot: 's1', gen: 3, flagged: true },
  // core:notices S-925 (play.rs at the 6.0.1 core b2542bea): ruled informational.
  chainJoinDeferred: { kind: 'chainJoinDeferred', reason: 'playingSceneEdited', sceneId: 'cccccccc-cccc-4ccc-8ccc-0000000000c1', count: 1 },
  switchLate: { kind: 'switchLate', reason: 'rearmLate', deckId: 'loop-a', count: 2 },
  // S-860c (render.rs, core #113): a registered render through a plugin this computer could not resolve.
  stemPluginUnavailable: { kind: 'stemPluginUnavailable', mediaKind: 'stem', sceneId: '11111111-1111-4111-8111-0000000000d1', trackId: 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1', recipe: 'track', slots: [{ slotId: 'dddddddd-dddd-4ddd-8ddd-0000000000a1', ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1', code: 'notInScanRecord' }] },
  // S-866 (rec_store.rs): the recording store's open, told once
  recStoreAutoResolved: { kind: 'recStoreAutoResolved', items: [{ kind: 'tempQuarantined', name: 'take.tmp' }] },
  importStalled: { kind: 'importStalled', path: '/Users/x/Downloads/Big Loop.aif' },
  // ADR 0006 C-7 amendment 3 (a Save As that replaced a project): the delete after the answer.
  replacedRemoved: { kind: 'replacedRemoved', path: '/Users/x/Music/Song.sasproject' },
  replaceLeftover: { kind: 'replaceLeftover', path: '/Users/x/Music/Song.sasproject', leftover: '/Users/x/Music/.Song.sasproject.tmp-41-3', why: 'Permission denied (os error 13)' },
  mediaIndexRefused: { kind: 'mediaIndexRefused', why: 'bad json', flagged: true },
  memoryPressure: { kind: 'memoryPressure', demoted: 3, wiredBytes: 100 * MB },
  memoryPressureLevel: { kind: 'memoryPressureLevel', level: 'Critical' },
  mlockRefused: { kind: 'mlockRefused', sha: SHA_A, bytes: MB, error: 'Again' },
  nonFiniteSamples: { kind: 'nonFiniteSamples', sha: SHA_A, count: 12 },
  notCompiled: { kind: 'notCompiled', items: [{ what: 'tracktionFx', slotId: 'nope', ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1', builtin: 'reverb', reason: 'tracktion built-in' }] },
  pluginChainRebuildFailed: { kind: 'pluginChainRebuildFailed', ownerId: 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1', slotIds: ['dddddddd-dddd-4ddd-8ddd-0000000000a1'], reason: 'load failed' },
  pressureUnreadable: { kind: 'pressureUnreadable' },
  publishFailed: { kind: 'publishFailed', errorCode: 'PUBLISH_FAILED', why: 'Busy' },
  sessionNewer: { kind: 'sessionNewer', found: 'sas-session/2', supported: 'sas-session/1' },
  takeFinalizeFailed: { kind: 'takeFinalizeFailed', tmpPath: '/r/take-7.wav.tmp', chunkIndex: 4, why: 'No space left on device' },
  takeJournalBadLine: { kind: 'takeJournalBadLine', line: '../../etc' },
  takeJournalUnreadable: { kind: 'takeJournalUnreadable', why: 'permission denied' },
  takeLost: { kind: 'takeLost', filePath: '/r/take-3.wav.tmp' },
  takeRecovered: { kind: 'takeRecovered', filePath: '/r/take-3.wav', originalPath: '/r/take-3.wav.tmp', sha256: SHA_A, chunkIndex: 2, durationMs: 42_000, sampleRate: 48000, channels: 2 },
  takeRecoveryFailed: { kind: 'takeRecoveryFailed', why: 'panic' },
  takeUnreachable: { kind: 'takeUnreachable', filePath: '/Volumes/Rec/take-4.wav.tmp', why: 'ENOENT' },
  takeUnrecoverable: { kind: 'takeUnrecoverable', filePath: '/r/take-5.wav.tmp', why: 'no header' },
  trashUnreadable: { kind: 'trashUnreadable', files: ['trash/t1.jsonl'], why: 'set-aside files in trash/ that cannot be read in full' },
  zoneTooLarge: { kind: 'zoneTooLarge', sha: SHA_A, path: 'audio/Huge Choir.wav', bytes: 64 * MB, limit: 32 * MB },
  // Not in the extractor's list (the core passes these kinds through a variable), shown all the same.
  deviceLost: { kind: 'deviceLost', device: 'BuiltInSpeakerDevice', reason: 'changed', why: 'rate changed', fallback: 'dummy' },
  builtInFxNotStripped: { kind: 'builtInFxNotStripped', why: 'refused' },
  // S-761 (core 980bda46, S-716): the arrangement's live bus effects (one-off events; core-play-cancelled.s761).
  busFxEditDropped: { kind: 'busFxEditDropped', slotId: 'dddddddd-dddd-4ddd-8ddd-0000000000a1', kept: 'composition', flagged: true },
  arrangementBusFxLoading: { kind: 'arrangementBusFxLoading', items: [{ what: 'arrangementBusFx', slotId: 'dddddddd-dddd-4ddd-8ddd-0000000000a1' }], flagged: true },
};

/** [title, severity] per kind with words; the informational ones are absent. */
const WORDS: Record<string, [string, CoreProjectBanner['severity']]> = {
  arrangementJournalLate: ['Saving an arrangement change', 'info'],
  audioCollecting: ['Copying audio into the project', 'info'],
  audioUnavailable: ["Audio file can't be read", 'warning'],
  audioUndecodable: ["Audio file can't be played", 'warning'],
  blobCorrupt: ['Audio file damaged', 'error'],
  builtInFxStripped: ['Retired effects removed', 'info'],
  compileFailed: ['Playback not updated', 'error'],
  deviceRefused: ['No sound: audio output refused', 'error'],
  fdLimitLow: ['Engine limited to fewer connections', 'warning'],
  formatUpgradeRefused: ['Opened read-only', 'warning'],
  importStalled: ['Import seems stuck', 'warning'],
  replaceLeftover: ["The replaced project wasn't fully deleted", 'warning'],
  mediaIndexRefused: ['Saved renders not reused', 'info'],
  memoryPressure: ['Your Mac is low on memory', 'warning'],
  audioOverBudget: ['Large song', 'info'],
  mlockRefused: ['Some audio not kept ready', 'warning'],
  nonFiniteSamples: ['Damaged samples silenced', 'warning'],
  notCompiled: ["Some parts don't play yet", 'warning'],
  pluginChainRebuildFailed: ['Plugin change not applied', 'warning'],
  publishFailed: ['Playback not updated', 'error'],
  sessionNewer: ['Playback setup not restored', 'info'],
  takeFinalizeFailed: ['Recording not saved in full', 'error'],
  takeJournalBadLine: ['Recording list damaged', 'warning'],
  takeJournalUnreadable: ["Interrupted recordings can't be checked", 'warning'],
  takeLost: ['Recording lost', 'warning'],
  takeRecovered: ['Recording recovered', 'info'],
  takeRecoveryFailed: ['Recordings not recovered', 'warning'],
  takeUnreachable: ["Recording can't be reached", 'warning'],
  takeUnrecoverable: ["Recording couldn't be recovered", 'warning'],
  trashUnreadable: ["The project's trash can't be read", 'warning'],
  zoneTooLarge: ['Sample too large for the sampler', 'warning'],
  stemPluginUnavailable: ['A plugin is missing on this computer', 'warning'],
  deviceLost: ['No sound: audio output lost', 'error'],
  builtInFxNotStripped: ['Retired effects kept', 'info'],
  busFxEditDropped: ['Bus effect edit not kept', 'warning'],
  arrangementBusFxLoading: ['Bus effects still loading', 'warning'],
};

/** What the app tells for one notice outside the session (the three word modules, in the session's order). */
function wordsFor(n: CoreProjectNotice, prev: CorePlaybackIssue[] = []): CoreProjectBanner | null {
  if (isEngineNotice(n)) return engineNoticeBanner(n);
  const step = applyPlaybackNotice(prev, n, names());
  if (step) return step.toast ?? (n.kind === 'audioOverBudget' ? step.issues[0]?.banner ?? null : null); // a quiet line, no toast
  return noticeBanner(n);
}

describe('S-563: every core notice kind has words or a reason', () => {
  it('the fixture covers the 35 kinds of the brief', () => {
    expect(MISSING).toHaveLength(35);
    for (const k of MISSING) expect(FAKE[k]).toBeDefined();
  });

  it.each(Object.keys(FAKE).filter((k) => k !== 'audioCollected'))('%s: its words, or informational with a reason', (kind) => {
    const n = FAKE[kind];
    const reason = Object.prototype.hasOwnProperty.call(INFORMATIONAL_NOTICE_REASONS, kind) ? INFORMATIONAL_NOTICE_REASONS[kind] : null;
    if (reason !== null) {
      expect(WORDS[kind]).toBeUndefined();
      expect(reason.length).toBeGreaterThan(20);
      expect(wordsFor(n)).toBeNull();
      return;
    }
    const b = wordsFor(n);
    expect(b).not.toBeNull();
    expect([b?.title, b?.severity]).toEqual(WORDS[kind]);
    // Plain words: no wire field names or codes, no hashes, no em dashes.
    for (const key of Object.keys(n)) if (/[A-Z]/.test(key)) expect(b?.message).not.toContain(key);
    expect(b?.message).not.toMatch(/_[A-Z]{3,}|\u2014/);
    expect(b?.message).not.toContain(SHA_A);
    expect(b?.title).not.toContain(n.kind);
  });

  it('audioCollected: told only after its copy was told, and the copy issue is dropped', () => {
    expect(applyPlaybackNotice([], FAKE.audioCollected, names())).toEqual({ issues: [], toast: null });
    const a = applyPlaybackNotice([], FAKE.audioCollecting, names());
    expect(a?.toast?.message).toMatch(/^The audio file "Long Pad.wav" \(300 MB\) is large and lives outside the project/);
    expect(a?.issues.map((i) => i.key)).toEqual([`audioCollecting:${SHA_A}`]);
    const b = applyPlaybackNotice(a?.issues ?? [], FAKE.audioCollected, names());
    expect(b?.issues).toEqual([]);
    expect(b?.toast).toMatchObject({ title: 'Audio copied into the project', severity: 'info', message: 'The audio file "Long Pad.wav" is in the project now and plays.' });
  });

  it('exactly the informational kinds are ruled so, each with a reason', () => {
    expect(Object.keys(INFORMATIONAL_NOTICE_REASONS).sort()).toEqual(['chainJoinDeferred', 'deckClonesStripped', 'handbackStateLate', 'memoryPressureLevel', 'pressureUnreadable', 'recStoreAutoResolved', 'replacedRemoved', 'switchLate']);
    for (const k of MISSING) expect(WORDS[k] !== undefined || k === 'audioCollected' || INFORMATIONAL_NOTICE_REASONS[k] !== undefined).toBe(true);
  });

  it('the routing sets do not overlap, and the project kinds stay out of the playback module (the legacy engine untouched)', () => {
    for (const k of ENGINE_NOTICE_KINDS) expect(PLAYBACK_NOTICE_KINDS.has(k)).toBe(false);
    for (const k of RUNTIME_NOTICE_KINDS) {
      expect(PLAYBACK_NOTICE_KINDS.has(k)).toBe(true);
      expect(noticeBanner({ kind: k })).toBeNull();
      expect(isEngineNotice({ kind: k, sha: SHA_A, path: 'audio/x.wav' })).toBe(false);
    }
    for (const k of Object.keys(INFORMATIONAL_NOTICE_REASONS)) {
      expect(PLAYBACK_NOTICE_KINDS.has(k) || ENGINE_NOTICE_KINDS.has(k)).toBe(false);
    }
  });

  it('audioUnavailable with a file is the project\'s (held, silent); without one the store could not start (engine-wide)', () => {
    expect(isEngineNotice(FAKE.audioUnavailable)).toBe(false);
    const step = applyPlaybackNotice([], FAKE.audioUnavailable, names());
    expect(step?.toast?.message).toBe('The audio file "kick.wav" can\'t be read (it isn\'t there any more), so it is silent. If it is on an external drive, connect it and reopen the project.');
    const store = { kind: 'audioUnavailable', why: 'the audio store: spawn failed' };
    expect(isEngineNotice(store)).toBe(true);
    expect(engineNoticeBanner(store)).toMatchObject({ severity: 'error', title: 'No sound: audio files unavailable' });
  });

  it('a hash-named package file is "an audio file", never its hash', () => {
    expect(wordsFor(FAKE.blobCorrupt)?.message).toMatch(/^An audio file in this project is damaged/);
  });

  it('the device words name the output and the reason; the dummy fallback is "plays silently"', () => {
    expect(engineNoticeBanner(FAKE.deviceRefused)?.message).toBe(
      "The new engine can't use the default audio output (its buffer size is too small), so it plays silently. Check the output in macOS Sound settings and its buffer size in Audio MIDI Setup, then quit and reopen Signals & Sorcery Lab."
    );
    expect(engineNoticeBanner({ ...FAKE.deviceRefused, device: 'MOTU M2', reason: 'hogged' })?.message).toMatch(/^The new engine can't use the audio output "MOTU M2" \(another app has exclusive use of it\)/);
    expect(engineNoticeBanner(FAKE.deviceLost)?.message).toMatch(/^The audio output "BuiltInSpeakerDevice" was changed by another app/);
    expect(engineNoticeBanner({ ...FAKE.deviceLost, reason: 'notAlive' })?.message).toMatch(/stopped working or was disconnected/);
    expect(engineNoticeBanner({ ...FAKE.deviceLost, reason: 'headphonesUnplugged' })).toMatchObject({ severity: 'warning', title: 'Headphones unplugged' });
  });

  it('recording recovery names the file and the length', () => {
    expect(engineNoticeBanner(FAKE.takeRecovered)?.message).toBe('A recording interrupted last time (42 s) was recovered and saved as "take-3.wav" in its recordings folder.');
    expect(engineNoticeBanner(FAKE.takeFinalizeFailed)?.message).toMatch(/kept in "take-7.wav.tmp"\. Check that the disk has free space\.$/);
  });

  it('notCompiled: one toast for the new items, named from the document, at most three sentences', () => {
    const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b1';
    const items = [
      { what: 'external', slotId: 'dddddddd-dddd-4ddd-8ddd-0000000000a1', ownerId: owner, instrument: true, reason: 'external' },
      { what: 'builtinFx', slotId: 'x', ownerId: owner, builtin: 'reverb', reason: 'builtin' },
      { what: 'streamed', sample: 'audio/x.wav', slotId: 'y', trackId: owner, reason: 'streamed' },
      { what: 'streamed', sample: 'audio/z.wav', slotId: 'z', trackId: 'aaaaaaaa-aaaa-4aaa-8aaa-0000000000b2', reason: 'streamed' },
    ];
    const layer = { what: 'arrangementLayer', trackKey: `s|${owner}`, stemPath: 'stems/x.wav', cause: 'tooLong', reason: 'is too long' };
    const silent = applyPlaybackNotice([], { kind: 'notCompiled', items: [layer] }, names())?.toast;
    expect(silent?.message).toMatch(/^"Bass" is silent: it is too long .*should last\.$/);
    const step = applyPlaybackNotice([], { kind: 'notCompiled', items }, names());
    expect(step?.issues).toEqual([]);
    expect(step?.toast?.message).toBe(
      '"Diva" on "Bass" isn\'t loaded, so its notes are silent. The built-in reverb on "Bass" is from an older version of Studio and isn\'t played any more, so the sound passes through it. A sample in the sampler on "Bass" is too large to keep in memory, so its notes are silent. And 1 more. Renders sound the same as live playback.'
    );
    expect(applyPlaybackNotice([], { kind: 'notCompiled', items: [items[0]] }, names())?.toast?.message).toMatch(/so its notes are silent\. Renders sound the same as live playback\.$/);
    // S-605: S-593 streams long clips; an older core's `streamedClip` item has no words of its own any more.
    const old = applyPlaybackNotice([], { kind: 'notCompiled', items: [{ what: 'streamedClip', clipId: 'c1', trackId: owner }] }, names());
    expect(old?.toast?.message).toBe('A part of the project is not played. Renders sound the same as live playback.');
    expect(old?.toast?.message).not.toMatch(/32 MB/);
    expect(applyPlaybackNotice([], { kind: 'notCompiled', items: [] }, names())?.toast).toBeNull();
  });

  it('a bus effect that the arrangement leaves out: why, and whether an export has it', () => {
    const left = (...items: object[]): string | undefined =>
      applyPlaybackNotice([], { kind: 'notCompiled', items: items.map((i) => ({ what: 'arrangementBusFx', busKey: 's|@signalsandsorcery/drum-generator', fxIndex: 0, ...i })) }, null)?.toast?.message;
    const plugin = { slotId: 'a', kind: 'external', pluginId: 'VST3-Big Room-1234-5678', reason: 'not enough memory' };
    expect(left(plugin)).toBe('There is not enough memory to play this arrangement\'s bus effect "Big Room" on the drum bus, so its bus plays without it. Close other apps, then reopen the project. Exports have it.');
    for (const kind of ['builtin', 'tracktion']) {
      expect(left({ slotId: 'b', kind, pluginId: 'reverb' })).toBe('This arrangement\'s built-in bus effect "Reverb" on the drum bus isn\'t played in arrangements, live or in exports: its bus plays without it.');
    }
  });

  it('compileFailed for the arrangement says so', () => {
    expect(wordsFor({ kind: 'compileFailed', errorCode: 'ARRANGEMENT', why: 'x' })?.title).toBe('Arrangement playback not updated');
  });

  it('formatUpgradeRefused is a read-only notice: sticky, cleared when the document becomes writable', () => {
    expect(READ_ONLY_NOTICE_KINDS.has('formatUpgradeRefused')).toBe(true);
    expect(stickyBanner('reader', null, [FAKE.formatUpgradeRefused])?.message).toMatch(/older version of Signals & Sorcery Lab /);
  });
});

describe('S-563: the noisy kinds are rate-limited', () => {
  it('nonFiniteSamples: one issue, told once; later files update its words without telling', () => {
    const a = applyPlaybackNotice([], FAKE.nonFiniteSamples, names());
    expect(a?.toast?.message).toMatch(/^An audio file in this project held 12 sample values that aren't valid numbers/);
    const b = applyPlaybackNotice(a?.issues ?? [], { kind: 'nonFiniteSamples', sha: SHA_B, count: 3 }, names());
    expect(b?.toast).toBeNull();
    expect(b?.issues).toHaveLength(1);
    expect(b?.issues[0].banner.message).toMatch(/^2 audio files in this project held 15 sample values/);
    const c = applyPlaybackNotice(b?.issues ?? [], { kind: 'nonFiniteSamples', sha: SHA_B, count: 1 }, names());
    expect(c?.toast).toBeNull();
    expect(c?.issues[0].shas).toEqual([SHA_A, SHA_B]);
  });

  it('audioOverBudget: 83 notices are one quiet line, which goes when nothing is over any more', () => {
    let issues: CorePlaybackIssue[] = [];
    for (let i = 1; i <= 83; i += 1) {
      const step = applyPlaybackNotice(issues, { ...FAKE.audioOverBudget, unwiredBytes: i * MB }, names())!;
      expect(step.toast).toBeNull();
      issues = step.issues;
    }
    expect(issues).toHaveLength(1);
    expect(playbackSummary(issues)).toMatchObject({ severity: 'info', title: 'Large song', sticky: false, message: expect.stringMatching(/All of it plays/) });
    expect(playbackSummary(issues)!.message).not.toMatch(/\d/);
    expect(applyPlaybackNotice(issues, { ...FAKE.audioOverBudget, unwiredBytes: 0 }, names())).toEqual({ issues: [], toast: null });
  });

  it('mlockRefused: told when first seen, then held quietly', () => {
    let issues: CorePlaybackIssue[] = [];
    const told: string[] = [];
    for (const n of [FAKE.mlockRefused, { ...FAKE.mlockRefused, sha: SHA_B }]) {
      const s = applyPlaybackNotice(issues, n, names());
      issues = s?.issues ?? issues;
      if (s?.toast) told.push(s.toast.title);
    }
    expect(told).toEqual(['Some audio not kept ready']);
    expect(issues.find((i) => i.key === 'mlockRefused')?.banner.message).toMatch(/^The operating system refused the memory to keep 2 audio files ready/);
  });

  it('a silent file is one issue per file: the same notice again is not told again', () => {
    const a = applyPlaybackNotice([], FAKE.zoneTooLarge, names());
    expect(a?.toast?.message).toBe('The audio file "Huge Choir.wav" (64 MB) is over the 32 MB limit for a sampler sample, so its notes are silent. Use a shorter sample, or put it on an audio track instead.');
    const b = applyPlaybackNotice(a?.issues ?? [], FAKE.zoneTooLarge, names());
    expect(b?.toast).toBeNull();
    expect(playbackSummary(b?.issues ?? [])?.title).toBe('Sample too large for the sampler');
  });

  it('red team (1): 40 unreadable files on an unplugged drive are one toast and one header line, three named', () => {
    let issues: CorePlaybackIssue[] = [];
    const told: string[] = [];
    for (let i = 0; i < 40; i++) {
      const s = applyPlaybackNotice(issues, { kind: 'audioUnavailable', sha: i.toString(16).padStart(64, '0'), path: `/Volumes/Ext/clip-${i}.wav`, error: 'NotFound' }, names());
      issues = s?.issues ?? issues;
      if (s?.toast) told.push(s.toast.message);
    }
    expect(told).toEqual(['The audio file "clip-0.wav" can\'t be read (it isn\'t there any more), so it is silent. If it is on an external drive, connect it and reopen the project.']);
    expect(issues).toHaveLength(1);
    expect(playbackSummary(issues)).toMatchObject({
      title: "Audio files can't be read",
      message: '40 audio files ("clip-0.wav", "clip-1.wav", "clip-2.wav" and 37 more) can\'t be read, so they are silent. If they are on an external drive, connect it and reopen the project.',
    });
    // Each per-file kind is its own one issue; the same file again changes nothing.
    const z = applyPlaybackNotice(issues, FAKE.zoneTooLarge, names());
    const z2 = applyPlaybackNotice(z?.issues ?? [], { ...FAKE.zoneTooLarge, sha: SHA_B, path: 'audio/Big Strings.wav' }, names());
    expect(z2?.toast).toBeNull();
    expect(z2?.issues.map((i) => i.key)).toEqual(['audioUnavailable', 'zoneTooLarge']);
    expect(z2?.issues[1].banner.message).toBe('2 audio files ("Huge Choir.wav" and "Big Strings.wav") are over the 32 MB limit for a sampler sample, so their notes are silent. Use shorter samples, or put them on audio tracks instead.');
    const c = applyPlaybackNotice([], FAKE.blobCorrupt, names());
    const c2 = applyPlaybackNotice(c?.issues ?? [], { ...FAKE.blobCorrupt, sha: SHA_B, path: `/p/audio/${SHA_B}.wav` }, names());
    expect(c2?.issues[0].banner).toMatchObject({ title: 'Audio files damaged', message: expect.stringMatching(/^2 audio files in this project are damaged/) });
  });

  it('pluginChainRebuildFailed is held on its first slot and resolved by pluginResolved {code}', () => {
    const a = applyPlaybackNotice([], FAKE.pluginChainRebuildFailed, names());
    expect(a?.toast?.message).toBe('The plugins on "Bass" couldn\'t be reloaded after a change, so it keeps playing with its previous plugin setup. Undo the change, or remove and add the plugin again.');
    const slot = 'dddddddd-dddd-4ddd-8ddd-0000000000a1';
    expect(a?.issues.map((i) => i.key)).toEqual([`pluginChainRebuildFailed:${slot}`]);
    expect(applyPlaybackNotice(a?.issues ?? [], FAKE.pluginChainRebuildFailed, names())?.toast).toBeNull();
    const r = applyPlaybackNotice(a?.issues ?? [], { kind: 'pluginResolved', slotId: slot, code: 'pluginChainRebuildFailed' }, names());
    expect(r?.issues).toEqual([]);
  });

  it('engine notice keys: a device per device and reason; a take per file', () => {
    expect(engineNoticeKey(FAKE.deviceRefused)).toBe('deviceRefused:default:belowFloor');
    expect(engineNoticeKey(FAKE.takeLost)).toBe('takeLost:/r/take-3.wav.tmp');
    expect(engineNoticeKey(FAKE.memoryPressure)).toBe('memoryPressure');
    expect(ENGINE_NOTICE_COOLDOWN_MS.memoryPressure).toBe(600_000);
  });
});

describe('S-563: the session tells the new kinds', () => {
  let scratch: string;
  let library: LibraryIndex;
  let toasts: CoreSessionToast[];
  let logs: string[];
  let engine: TranscriptEngine;
  let doc: Record<string, unknown>;
  let nowMs: number;

  function open(snapshotEvents: Ev[] = [], openEvents: Ev[] = []): Promise<unknown> {
    const pkgDir = path.join(scratch, 'Song.sasproject');
    writePackage(pkgDir);
    const real = fs.realpathSync.native(pkgDir);
    engine = new TranscriptEngine([
      { method: 'transport.stop', reply: ok({ success: true }) },
      {
        method: 'project.open',
        events: openEvents,
        reply: ok({ success: true, path: real, seq: 4, committed: { generation: 3, lastSeq: 4 }, replayed: 0, mode: 'readWrite', stale: {}, notices: [] }),
      },
      {
        method: 'project.snapshot',
        events: snapshotEvents,
        reply: ok({ seq: 4, committed: { generation: 3, lastSeq: 4 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 }, session: {}, stale: {}, schedule: null, project: doc }),
      },
    ]);
    const listeners: Array<(e: { eventName: string; params: Record<string, unknown> }) => void> = [];
    engine.emit = (e): void => listeners.forEach((l) => l({ eventName: e.name, params: e.params }));
    const deps: CoreProjectSessionDeps = {
      client: makeCoreProjectClient(
        () => Promise.resolve(engine),
        (listener) => {
          listeners.push(listener);
          return () => undefined;
        }
      ),
      library: () => library,
      cleanupForSwitch: () => Promise.resolve(),
      applyBinding: () => undefined,
      emitSwitched: () => undefined,
      emitProjectLoaded: () => undefined,
      toast: (t) => toasts.push(t),
      defaultProjectsFolder: () => path.join(scratch, 'Music'),
      homeDir: () => path.join(scratch, 'home'),
      now: () => new Date(nowMs),
      log: (m) => logs.push(m),
      warn: (m) => logs.push(m),
      noticeNames: () => names(),
      sceneName: (id) => (id === '11111111-1111-4111-8111-0000000000d1' ? 'Verse' : null),
    };
    setCoreProjectSessionDeps(deps);
    return openCoreProject({ kind: 'core', path: pkgDir });
  }

  const ev = (n: CoreProjectNotice): Ev => ({ name: 'projectNotice', params: n });

  beforeEach(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 's563-session-')));
    fs.mkdirSync(path.join(scratch, 'home'), { recursive: true });
    library = new LibraryIndex(path.join(scratch, 'library.db'));
    toasts = [];
    logs = [];
    doc = model(true);
    nowMs = Date.parse('2026-11-12T12:00:00Z');
    _resetCoreProjectSessionForTests();
  });
  afterEach(() => {
    _resetCoreProjectSessionForTests();
    library.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('a runtime notice on the open project: held and told once; the project kinds as toasts', async () => {
    await open();
    engine.emit(ev(FAKE.blobCorrupt));
    engine.emit(ev(FAKE.blobCorrupt));
    engine.emit(ev(FAKE.importStalled));
    engine.emit(ev(FAKE.compileFailed));
    expect(toasts.map((t) => t.title)).toEqual(['Audio file damaged', 'Import seems stuck', 'Playback not updated']);
    expect(getCurrentCoreProject()?.playbackIssues?.map((i) => i.key)).toEqual(['blobCorrupt']);
    expect(logs.some((l) => l.includes('compileFailed UNKNOWN_SCENE: unknown scene 1234'))).toBe(true);
  });

  it('S-761 (red team F1): a burst of 64 dropped edits is ONE toast, and the kept refusals are never evicted', async () => {
    await open();
    const refusal = { kind: 'commitRefused', op: 'commit', code: 'BLOB_MISSING', path: 'audio/ab/abcdef.wav', why: 'blob missing', generation: 3, unsaved: [], unsavedCount: 2 };
    engine.emit(ev(refusal));
    const before = getCurrentCoreProject()?.notices ?? [];
    expect(before.some((n) => n.kind === 'commitRefused')).toBe(true);
    toasts = [];
    const slot = (i: number): string => `dddddddd-dddd-4ddd-8ddd-${String(i).padStart(12, '0')}`;
    engine.emit(ev({ ...FAKE.busFxEditDropped }));
    for (let i = 1; i < 64; i++) engine.emit(ev({ kind: 'busFxEditDropped', slotId: slot(1000 + i), kept: 'composition', flagged: true }));
    engine.emit(ev(FAKE.arrangementBusFxLoading));
    expect(toasts).toEqual([]); // gathered until the burst ends
    flushCorePlaybackEvents();
    expect(toasts.map((t) => t.title)).toEqual(['Bus effect edits not kept', 'Bus effects still loading']);
    expect(toasts[0].message).toMatch(/^"[^"]+" on "Bass" and 63 more bus effects were edited in two places at once \(in the scenes and in the arrangement\)\. The scenes' edits were kept \(the arrangement is not playing\); the arrangement's edits were dropped\./);
    const cur = getCurrentCoreProject();
    if (!cur) throw new Error('no project');
    // Never among the notices: the refusal is still kept, and nothing else moved.
    expect(cur.notices).toEqual(before);
    expect(cur.playbackIssues ?? []).toEqual([]);
    const status = coreProjectStatus(cur);
    expect((status.refused as { code: string | null } | null)?.code).toBe('BLOB_MISSING');
    const events = status.playbackEvents as Array<{ kind: string; count: number; banner: { message: string } }>;
    expect(events.map((e) => [e.kind, e.count])).toEqual([
      ['busFxEditDropped', 64],
      ['arrangementBusFxLoading', 1],
    ]);
    expect(events.map((e) => e.banner.message)).toEqual(toasts.map((t) => t.message));
    // A plug-in that moves by itself makes one burst after another. They are counted, and told again after a while.
    const kinds = (): Array<[string, number]> => (coreProjectStatus(getCurrentCoreProject() ?? cur).playbackEvents as Array<{ kind: string; count: number }>).map((e) => [e.kind, e.count]);
    for (let i = 0; i < 20; i++) {
      nowMs += 150;
      engine.emit(ev({ ...FAKE.busFxEditDropped }));
      flushCorePlaybackEvents();
    }
    expect(toasts).toHaveLength(2);
    expect(kinds()).toEqual([['arrangementBusFxLoading', 1], ['busFxEditDropped', 84]]);
    nowMs += 5000;
    engine.emit(ev({ ...FAKE.busFxEditDropped, kept: 'arrangement' }));
    flushCorePlaybackEvents();
    expect(toasts.map((t) => t.title)).toEqual(['Bus effect edits not kept', 'Bus effects still loading', 'Bus effect edit not kept']);
    expect(kinds()).toEqual([['arrangementBusFxLoading', 1], ['busFxEditDropped', 1]]);
  });

  it('S-860c: stemPluginUnavailable names the track and the plugin from the held document, kept with its names', async () => {
    await open();
    engine.emit(ev(FAKE.stemPluginUnavailable));
    engine.emit(ev({ kind: 'stemPluginUnavailable', cache: 'sceneRender', sceneId: '11111111-1111-4111-8111-0000000000d1', recipe: 'scene', slots: [{ slotId: SLOT, ownerId: BASS, code: 'scanRecordAbsent' }] }));
    expect(toasts.map((t) => [t.title, t.message])).toEqual([
      ['A plugin is missing on this computer', '"Bass" was rendered without "Diva", which isn\'t available here, so the render wasn\'t saved as up to date. Open the project on a computer with "Diva" to render it fully.'],
      ['A plugin is missing on this computer', 'The scene "Verse" was rendered without "Diva", which isn\'t available here, so the render wasn\'t kept for reuse. Open the project on a computer with "Diva" to render it fully.'],
    ]);
    const kept = (getCurrentCoreProject()?.notices ?? []).filter((n) => n.kind === 'stemPluginUnavailable');
    expect(kept.map((n) => noticeBanner(n)?.message)).toEqual(toasts.map((t) => t.message));
  });

  it('S-761: the burst also ends by itself (its timer)', async () => {
    await open();
    jest.useFakeTimers();
    try {
      engine.emit(ev(FAKE.busFxEditDropped));
      expect(toasts.map((t) => t.title)).not.toContain('Bus effect edit not kept');
      jest.advanceTimersByTime(PLAYBACK_EVENT_BURST_MS);
      expect(toasts.map((t) => t.title)).toContain('Bus effect edit not kept');
    } finally {
      jest.useRealTimers();
    }
  });

  it('S-761 (red team F4): an event heard while a project opens is never told in the new project', async () => {
    await open([ev(FAKE.busFxEditDropped), ev(FAKE.arrangementBusFxLoading), ev(FAKE.zoneTooLarge)]);
    flushCorePlaybackEvents();
    const titles = toasts.map((t) => t.title);
    expect(titles).toContain('Sample too large for the sampler'); // the early buffer still works for held kinds
    expect(titles).not.toContain('Bus effect edit not kept');
    expect(titles).not.toContain('Bus effects still loading');
    expect(getCurrentCoreProject()?.playbackEvents ?? []).toEqual([]);
  });

  it('S-761 (re-review N1): a burst pending when the SAME package is opened again is dropped at the adoption', async () => {
    await open();
    const first = getCurrentCoreProject()?.id;
    engine.emit(ev(FAKE.busFxEditDropped)); // the outgoing document's edit, still gathering
    // Closed, then the same package opened again (a fresh open: this transcript has no core-to-core switch). The
    // burst's project id still matches, so only the drop at the adoption keeps it from being told.
    setCurrentCoreProject(null);
    await open();
    expect(getCurrentCoreProject()?.id).toBe(first); // the same project id: only the adoption tells them apart
    flushCorePlaybackEvents();
    expect(toasts.map((t) => t.title)).not.toContain('Bus effect edit not kept');
    expect(getCurrentCoreProject()?.playbackEvents ?? []).toEqual([]);
  });

  it('S-761: a burst gathered for one project is dropped when another is open at its end', async () => {
    await open();
    engine.emit(ev(FAKE.busFxEditDropped));
    const cur = getCurrentCoreProject();
    if (!cur) throw new Error('no project');
    setCurrentCoreProject({ ...cur, id: 'legacy-another' });
    flushCorePlaybackEvents();
    expect(toasts.map((t) => t.title)).not.toContain('Bus effect edit not kept');
  });

  it('a store notice between the open\'s reply and the adopted snapshot is not lost', async () => {
    await open([ev(FAKE.zoneTooLarge)]);
    expect(getCurrentCoreProject()?.playbackIssues?.map((i) => i.key)).toEqual(['zoneTooLarge']);
    expect(toasts.map((t) => t.title)).toContain('Sample too large for the sampler');
  });

  it('an engine notice is told with no project open, once per engine run', async () => {
    await open();
    setCurrentCoreProject(null);
    engine.emit(ev(FAKE.deviceRefused));
    engine.emit(ev(FAKE.deviceRefused));
    engine.emit(ev(FAKE.takeRecovered));
    expect(toasts.map((t) => [t.type, t.title])).toEqual([
      ['error', 'No sound: audio output refused'],
      ['info', 'Recording recovered'],
    ]);
    noteCoreEngineStarting(); // the engine restarted: its notices are told afresh
    engine.emit(ev(FAKE.deviceRefused));
    expect(toasts.filter((t) => t.title === 'No sound: audio output refused')).toHaveLength(2);
  });

  it('memoryPressure: at most once per cooldown', async () => {
    await open();
    engine.emit(ev(FAKE.memoryPressure));
    nowMs += 60_000;
    engine.emit(ev(FAKE.memoryPressure));
    expect(toasts.filter((t) => t.title === MEMORY_PRESSURE_TITLE)).toHaveLength(1);
    nowMs += ENGINE_NOTICE_COOLDOWN_MS.memoryPressure;
    engine.emit(ev(FAKE.memoryPressure));
    expect(toasts.filter((t) => t.title === MEMORY_PRESSURE_TITLE)).toHaveLength(2);
  });

  it('the informational kinds: one log line with the reason, no toast, kept in the history', async () => {
    await open();
    for (const k of Object.keys(INFORMATIONAL_NOTICE_REASONS)) engine.emit(ev(FAKE[k]));
    expect(toasts).toEqual([]);
    for (const k of Object.keys(INFORMATIONAL_NOTICE_REASONS)) expect(logs.some((l) => l.startsWith(`[CoreProject] notice ${k} (informational: `))).toBe(true);
    expect(getCurrentCoreProject()?.notices.map((n) => n.kind)).toEqual(Object.keys(INFORMATIONAL_NOTICE_REASONS));
  });

  it('the launch handshake\'s startupNotices and the forwarder\'s held notices are told when the session attaches, each once', async () => {
    noteCoreEngineStarting();
    holdCoreStartupNotices([FAKE.fdLimitLow, { kind: 'identityUnavailable', why: 'x' }]);
    holdEngineNotice(FAKE.deviceRefused);
    holdEngineNotice(FAKE.deviceRefused); // the forwarder's copy of one the session hears too
    await open();
    expect(toasts.map((t) => t.title)).toEqual(['Engine limited to fewer connections', 'No sound: audio output refused']);
    expect(toasts[0].message).toBe(
      "The new engine may only open 256 files at once (it wants 590), so it accepts 1 of 32 connections. Playback and saving are not affected; if the sas command line or another tool can't connect, quit and reopen Signals & Sorcery Lab."
    );
    engine.emit(ev(FAKE.deviceRefused)); // the same notice live: already told
    expect(toasts).toHaveLength(2);
    expect(takeHeldEngineNotices()).toEqual([]);
  });

  it('red team (2): while the session listens the forwarder holds nothing, and a held copy already told is never re-told', async () => {
    await open();
    engine.emit(ev(FAKE.memoryPressure));
    holdForwardedEngineNotice(FAKE.memoryPressure); // the forwarder's copy of the same event
    expect(takeHeldEngineNotices()).toEqual([]);
    holdEngineNotice(FAKE.memoryPressure); // a copy held anyway (e.g. from before the session listened)
    nowMs += ENGINE_NOTICE_COOLDOWN_MS.memoryPressure + 1;
    engine.emit(ev(FAKE.takeLost)); // the next engine notice drains the hold first
    expect(toasts.filter((t) => t.title === MEMORY_PRESSURE_TITLE)).toHaveLength(1);
    expect(toasts.map((t) => t.title)).toContain('Recording lost');
    // With the session gone, the forwarder holds again.
    _resetCoreProjectSessionForTests();
    holdForwardedEngineNotice(FAKE.takeLost);
    expect(takeHeldEngineNotices()).toEqual([FAKE.takeLost]);
  });

  it('red team (6): startupNotices hold only engine notices, never identityUnavailable', () => {
    holdCoreStartupNotices([{ kind: 'identityUnavailable', why: 'x' }, FAKE.fdLimitLow, { kind: 'formatNewer' }, null, 7]);
    expect(takeHeldEngineNotices()).toEqual([FAKE.fdLimitLow]);
  });

  it('a new engine spawn drops what was held for the previous one; the hold is bounded', () => {
    holdEngineNotice(FAKE.deviceRefused);
    noteCoreEngineStarting();
    expect(takeHeldEngineNotices()).toEqual([]);
    for (let i = 0; i < MAX_HELD_ENGINE_NOTICES + 5; i++) holdEngineNotice({ kind: 'takeLost', filePath: `/r/${i}` });
    holdEngineNotice('not a notice');
    holdCoreStartupNotices('nope');
    expect(takeHeldEngineNotices()).toHaveLength(MAX_HELD_ENGINE_NOTICES);
  });
});
