/**
 * @jest-environment node
 *
 * S-533 (+ the S-530 plugin notices): the app's words for the core's playback notices, in the core's shapes:
 *   - `pluginNotResolved {slotId, ownerId, code, reason}` and a render reply's `pluginNotices` (core `b4-core` 74270fb,
 *     live_chains.rs `notice`, render.rs `Outcome.plugin_notices`; D-425: bypassed, the render names it);
 *   - `pluginStateUnreadable {slotId, ownerId, reason}` (live_chains.rs `on_read_failed`; D-434: silent, named);
 *   - `pluginStateTooLarge {slotId, bytes}`, `pluginStateLost {slotId}` (ADR 0005 (e) rev 3; written, not emitted yet);
 *   - `zoneOverBudget {reason, zones: [{trackId, slotId, sample, reason}], unwiredBytes, budget}` (core `s514-zones`
 *     639f2b1 play.rs; D-420: silent live, full in renders), once per change, an empty set when all play again.
 * Each names the track and the plugin / instrument from the held document, is told once per state change and is
 * cleared when resolved. D-418: nothing here reaches a legacy-engine project (only the core session routes these kinds).
 * The fake core is the S4/S522 fixture plus a scripted lifecycle transcript (no engine, no DB, no real user data).
 */
import { writeFloatWavSync } from '../arranger/__tests__/stempack-fixtures';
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
  noticeNamesOf,
  parseRenderPluginNotices,
  playbackSummary,
  pruneResolvedIssues,
  renderPluginWarnings,
  PLAYBACK_NOTICE_KINDS,
  type CoreNoticeNames,
  type CorePlaybackIssue,
} from '../core-playback-notices';
import { noticeBanner } from '../core-project-notices';
import { defaultSlotName } from '../../tools/lib/resolver-source';
import { IDS } from './fixtures/core-s3-transcripts';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { everySceneOnce, FakeCoreTransport } from './fixtures/core-s522-fake-transport';
import { activeCoreDocument } from '../core-document-runtime';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests } from '../core-arrangement-doc';
import { _resetCoreSessionStemsForTests, _setCoreTransportEngineForTests, coreSessionStemPaths, renderCoreStems } from '../core-arrangement-transport';
import { CORE_TRANSPORT_TOOL_HANDLERS, startCoreArrangementStems } from '../../tools/core/core-transport-handlers';
import { JobManager } from '../job-manager';
import { readExportSummary, summaryWarnings } from '../../../renderer/components/arranger/arrangement-export-form';
import { LibraryIndex } from '../../library/library-index';
import { makeCoreProjectClient, type CoreProjectEngine } from '../core-project-client';
import {
  _resetCoreProjectSessionForTests,
  coreBindingState,
  openCoreProject,
  setCoreProjectSessionDeps,
  type CoreProjectSessionDeps,
  type CoreSessionToast,
} from '../core-project-session';
import { getCurrentCoreProject } from '../core-project-state';
import { parseCoreSnapshot } from '../core-document';

// These sentences are read as on a Mac, whatever system the test runs on (the others: system-words.test.ts).
jest.mock('../../../shared/system-words', () => {
  const real = jest.requireActual<typeof import('../../../shared/system-words')>('../../../shared/system-words');
  return { ...real, SYSTEM_WORDS: real.systemWordsFor('darwin') };
});

const ARR = '77777777-7777-4777-8777-777777777777';
const MB = 1024 * 1024;

function heldNames(): CoreNoticeNames {
  const d = activeCoreDocument();
  if (!d) throw new Error('no document');
  return noticeNamesOf(d.doc.project, (s) => defaultSlotName(s));
}

// ---------------------------------------------------------------------------------------------------------------
// The words (pure, names from the fixture document)
// ---------------------------------------------------------------------------------------------------------------

describe('the words, naming the track and the plugin from the held document', () => {
  let names: CoreNoticeNames;
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    installFakeCore(new FakeCore());
    names = heldNames();
  });
  afterEach(() => {
    uninstallFakeCore();
    jest.restoreAllMocks();
  });

  it('names a track slot, a bus slot and a sampler from the document', () => {
    expect(names.slot(IDS.slotBassSynth)).toEqual({ plugin: 'TAL-BassLine-101', type: 'external', owner: '"Bass"', format: 'vst3' });
    expect(names.slot(IDS.slotSampler)).toEqual({ plugin: 'Sampler', type: 'sampler', owner: '"Drums"' });
    expect(names.slot(IDS.slotReverb)?.plugin).toBe('Reverb');
    expect(names.track(IDS.lead)).toBe('Synth Lead');
    expect(names.slot('nope')).toBeNull();
  });

  it('pluginNotResolved (D-425): bypassed, named, live and in renders; each scan code in its words', () => {
    const n = { kind: 'pluginNotResolved', slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'notInScanRecord', reason: 'TAL (VST3) is not in the scan record; rescan' };
    const step = applyPlaybackNotice([], n, names);
    expect(step?.toast).toEqual({
      severity: 'warning',
      title: 'Plugin missing',
      message:
        `"TAL-BassLine-101" on "Bass" wasn't found on this Mac, so it is bypassed: the sound passes through without it, live and in renders. Install it and start Studio again to bring it back.`,
      sticky: false,
    });
    expect(step?.issues.map((i) => i.key)).toEqual([`pluginNotResolved:${IDS.slotBassSynth}`]);
    const say = (code: string, reason = ''): string => applyPlaybackNotice([], { ...n, code, reason }, names)?.toast?.message ?? '';
    expect(say('scanRecordAbsent')).toMatch(/can't be found yet: plugins haven't been scanned on this Mac, so it is bypassed.*Start Studio again/);
    expect(say('scanRecordInvalid')).toMatch(/this Mac's plugin list can't be read/);
    expect(say('ambiguous')).toMatch(/matches more than one installed copy of the plugin, so it is bypassed: the sound passes through without it, live and in renders\.$/);
    expect(say('somethingNew', 'the child refused it')).toMatch(/couldn't be loaded \(the child refused it\), so it is bypassed/);
  });

  it('an unknown slot falls back to its owner track, then to "a plugin"', () => {
    const owner = applyPlaybackNotice([], { kind: 'pluginNotResolved', slotId: 'gone', ownerId: IDS.lead, code: 'ambiguous', reason: '' }, names);
    expect(owner?.toast?.message).toMatch(/^A plugin on "Synth Lead" matches/);
    const none = applyPlaybackNotice([], { kind: 'pluginNotResolved', slotId: 'gone', ownerId: 'gone', code: 'ambiguous', reason: '' }, null);
    expect(none?.toast?.message).toMatch(/^A plugin matches/);
  });

  it('pluginStateUnreadable (D-434): silent with a notice naming it', () => {
    const step = applyPlaybackNotice([], { kind: 'pluginStateUnreadable', slotId: IDS.slotLeadSynth, ownerId: IDS.lead, reason: 'blob missing' }, names);
    expect(step?.toast).toEqual({
      severity: 'warning',
      title: 'Plugin silent',
      message: `"Surge XT" on "Synth Lead" is silent: its saved settings can't be read, so it is not loaded with any others. It keeps trying; the project is not changed.`,
      sticky: false,
    });
    expect(step?.issues).toHaveLength(1);
  });

  it('pluginStateTooLarge is held; pluginStateLost is told once and holds nothing', () => {
    const big = applyPlaybackNotice([], { kind: 'pluginStateTooLarge', slotId: IDS.slotLeadSynth, bytes: 80 * MB }, names);
    expect(big?.toast?.message).toBe('"Surge XT" on "Synth Lead" holds more settings than a project can save (80 MB), so the project keeps its last saved settings.');
    expect(big?.issues).toHaveLength(1);
    const lost = applyPlaybackNotice([], { kind: 'pluginStateLost', slotId: IDS.slotLeadSynth }, names);
    // S-541: the words name the plugin and the track ("an unsaved change in its window couldn't be kept").
    expect(lost?.toast?.message).toBe('"Surge XT" on "Synth Lead": an unsaved change in its window couldn\'t be kept; it has its last saved settings.');
    expect(lost?.issues).toEqual([]);
  });

  it('zoneOverBudget (D-420): the samplers named, silent live, full in renders; budget and refused', () => {
    const zones = [
      { trackId: IDS.drums, slotId: IDS.slotSampler, sample: 'audio/aa.wav', reason: 'budget' },
      { trackId: IDS.drums, slotId: IDS.slotSampler, sample: 'audio/bb.wav', reason: 'budget' },
    ];
    const step = applyPlaybackNotice([], { kind: 'zoneOverBudget', reason: 'budget', zones, unwiredBytes: 9, budget: 512 * MB }, names);
    expect(step?.toast).toEqual({
      severity: 'warning',
      title: 'Some samples are silent',
      message: `The sampler on "Drums" won't play live: the project's samples are over the playback memory budget (512 MB). Renders and bounces still include it.`,
      sticky: false,
    });
    const two = applyPlaybackNotice(
      [],
      { kind: 'zoneOverBudget', reason: 'refused', zones: [...zones, { trackId: IDS.lead, slotId: 'other-sampler', sample: 'audio/cc.wav', reason: 'refused' }], unwiredBytes: 9, budget: 1 },
      names
    );
    expect(two?.toast?.message).toBe(`The samplers on "Drums" and "Synth Lead" won't play live: the operating system refused the memory to keep their samples ready. Renders and bounces still include them.`);
  });

  it('dedupes per state change: the same state is not told again, a changed one is, an empty zone set clears', () => {
    const n = { kind: 'pluginNotResolved', slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'notInScanRecord', reason: 'x' };
    const first = applyPlaybackNotice([], n, names);
    const again = applyPlaybackNotice(first?.issues ?? [], n, names);
    expect(again?.toast).toBeNull();
    expect(again?.issues).toHaveLength(1);
    const changed = applyPlaybackNotice(again?.issues ?? [], { ...n, code: 'ambiguous' }, names);
    expect(changed?.toast?.message).toMatch(/matches more than one/);
    expect(changed?.issues).toHaveLength(1);
    const z = { kind: 'zoneOverBudget', reason: 'budget', zones: [{ trackId: IDS.drums, slotId: IDS.slotSampler, sample: 's', reason: 'budget' }], unwiredBytes: 1, budget: MB };
    const withZones = applyPlaybackNotice(changed?.issues ?? [], z, names);
    expect(withZones?.issues).toHaveLength(2);
    expect(applyPlaybackNotice(withZones?.issues ?? [], z, names)?.toast).toBeNull();
    const cleared = applyPlaybackNotice(withZones?.issues ?? [], { ...z, zones: [], unwiredBytes: 0 }, names);
    expect(cleared).toEqual({ issues: changed?.issues, toast: null });
  });

  it('a plugin issue is resolved once its slot is gone from the document; the zones are the core\'s to clear', () => {
    const a = applyPlaybackNotice([], { kind: 'pluginNotResolved', slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'ambiguous', reason: '' }, names)?.issues ?? [];
    const b = applyPlaybackNotice(a, { kind: 'pluginNotResolved', slotId: 'removed-slot', ownerId: IDS.bass, code: 'ambiguous', reason: '' }, names)?.issues ?? [];
    const c = applyPlaybackNotice(b, { kind: 'zoneOverBudget', reason: 'budget', zones: [{ trackId: 't', slotId: 'gone-sampler', sample: 's', reason: 'budget' }], unwiredBytes: 1, budget: 1 }, names)?.issues ?? [];
    expect(pruneResolvedIssues(c, names).map((i) => i.key)).toEqual([`pluginNotResolved:${IDS.slotBassSynth}`, 'zoneOverBudget']);
    expect(pruneResolvedIssues(a, names)).toBe(a);
  });

  it('the header line: one issue is its banner, several are counted', () => {
    expect(playbackSummary([])).toBeNull();
    const one: CorePlaybackIssue[] = applyPlaybackNotice([], { kind: 'pluginStateUnreadable', slotId: IDS.slotLeadSynth, ownerId: IDS.lead, reason: 'r' }, names)?.issues ?? [];
    expect(playbackSummary(one)?.title).toBe('Plugin silent');
    const two = applyPlaybackNotice(one, { kind: 'pluginNotResolved', slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'ambiguous', reason: '' }, names)?.issues ?? [];
    const s = playbackSummary(two);
    expect(s?.title).toBe('2 playback notices');
    expect(s?.message).toMatch(/is silent.*is bypassed/);
  });

  it('other kinds are not this module\'s; these kinds have no legacy banner of their own', () => {
    expect(applyPlaybackNotice([], { kind: 'clipOverBudget', clipIds: ['a'] }, names)).toBeNull();
    for (const kind of PLAYBACK_NOTICE_KINDS) expect(noticeBanner({ kind, slotId: IDS.slotBassSynth })).toBeNull();
  });

  it('a render\'s pluginNotices: one warning per slot, named, "bypassed, as live playback does"', () => {
    const raw = [
      { slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'scanRecordAbsent', reason: 'no plugin scan record on this machine; scan plugins' },
      { slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'scanRecordAbsent', reason: 'again' },
      { ownerId: 'no slot id' },
      'junk',
    ];
    const parsed = parseRenderPluginNotices(raw);
    expect(parsed).toHaveLength(2);
    expect(parseRenderPluginNotices(undefined)).toEqual([]);
    expect(renderPluginWarnings(parsed, names)).toEqual([
      `PLUGIN_BYPASSED: "TAL-BassLine-101" on "Bass" can't be found yet: plugins haven't been scanned on this Mac, so the render played it bypassed, as live playback does. Start Studio again, then render again to include it.`,
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Renders: the stems' replies, arrangement_start and the export's report
// ---------------------------------------------------------------------------------------------------------------

async function job(id: unknown): Promise<{ status: string; result?: unknown; error?: string }> {
  const end = Date.now() + 5000;
  for (;;) {
    const j = JobManager.getInstance().getJob(String(id));
    if (j && (j.status === 'completed' || j.status === 'failed')) return j;
    if (Date.now() > end) throw new Error(`job ${String(id)} did not finish`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('a render that played a plugin bypassed names it in the result (D-425)', () => {
  let fake: FakeCoreTransport;
  let dir: string;
  const notice = { slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'notInScanRecord', reason: 'TAL-BassLine-101 (VST3) is not in the scan record; rescan' };

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    installFakeCore(new FakeCore());
    _setCoreArrangementListingForTests(() => [{ id: ARR, name: 'Arrangement', updatedSeq: 1 } as never]);
    _setCoreArrangementClientForTests(everySceneOnce);
    fake = new FakeCoreTransport(() => activeCoreDocument()?.doc ?? null);
    fake.arrangements.add(ARR);
    fake.pluginNoticesOf.set(IDS.bass, [notice]);
    _setCoreTransportEngineForTests(fake);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 's533-export-'));
    fake.onOutputWritten = (outputPath): void => {
      expect(path.resolve(outputPath).startsWith(path.resolve(dir) + path.sep)).toBe(true);
      writeFloatWavSync(outputPath, new Float32Array(2), 2, 48_000);
    };
  });
  afterEach(() => {
    _setCoreTransportEngineForTests(null);
    _setCoreArrangementListingForTests(null);
    _setCoreArrangementClientForTests(null);
    uninstallFakeCore();
    jest.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('renderCoreStems keeps each registered layer\'s pluginNotices', async () => {
    const d = activeCoreDocument();
    if (!d) throw new Error('no doc');
    const out = await renderCoreStems([{ sceneId: IDS.verse, trackId: IDS.bass }, { sceneId: IDS.verse, trackId: IDS.drums }], { projectId: d.state.id });
    expect(out.registered).toHaveLength(2);
    // S-664: each registered path is kept for this session, by scene and track (the pane's waveforms overlay it).
    const session = coreSessionStemPaths(d.state.id);
    for (const r of out.registered) if (r.path !== null) expect(session.get(`${r.sceneId}\u0000${r.trackId}`)).toBe(r.path);
    expect(coreSessionStemPaths('core:/elsewhere/Other.sasproject').size).toBe(0);
    _resetCoreSessionStemsForTests();
    expect(coreSessionStemPaths(d.state.id).size).toBe(0);
    expect(out.pluginNotices).toEqual([{ sceneId: IDS.verse, trackId: IDS.bass, slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'notInScanRecord', reason: notice.reason }]);
  });

  it('a reply without pluginNotices adds nothing (the field is absent when empty)', async () => {
    fake.pluginNoticesOf.clear();
    const d = activeCoreDocument();
    if (!d) throw new Error('no doc');
    const out = await renderCoreStems([{ sceneId: IDS.verse, trackId: IDS.bass }], { projectId: d.state.id });
    expect(out.pluginNotices).toEqual([]);
  });

  it('arrangement_start: the warnings name the plugin and the track', async () => {
    const r = await startCoreArrangementStems(ARR, true, 3, () => undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const ch = r.data.changes as { warnings: string[]; bypassedPlugins?: unknown[] };
    expect(ch.warnings).toEqual([expect.stringMatching(/^PLUGIN_BYPASSED: "TAL-BassLine-101" on "Bass" wasn't found on this Mac, so its track is silent in the render.*render again/)]);
    expect(ch.bypassedPlugins).toEqual([{ sceneId: IDS.verse, trackId: IDS.bass, slotId: IDS.slotBassSynth, code: 'notInScanRecord', reason: notice.reason }]);
  });

  it('arrangement_export: the report shows it, and the Export dialog reads the core\'s report (metadataPath null)', async () => {
    const r = await CORE_TRANSPORT_TOOL_HANDLERS.arrangement_export({ path: dir, name: 'Song', outputs: ['mix', 'stems'] }); // J10: no master (no audio tool here)
    expect(r.success).toBe(true);
    const j = await job((r as { jobId?: string }).jobId ?? (r.changes as { jobId?: string }).jobId);
    expect(j.status).toBe('completed');
    const ch = (j.result as { changes: Record<string, unknown> }).changes;
    expect(ch.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^PLUGIN_BYPASSED: "TAL-BassLine-101" on "Bass"/)]));
    const summary = readExportSummary(j.result);
    expect(summary).not.toBeNull();
    if (!summary) return;
    const shown = summaryWarnings(summary);
    expect(shown).toEqual(expect.arrayContaining([{ code: 'PLUGIN_BYPASSED', text: expect.stringMatching(/^"TAL-BassLine-101" on "Bass" wasn't found on this Mac/) }]));
  });

  it('a plugin that did not hand over its settings, and a code this app does not know, reach the Export dialog in words', async () => {
    fake.pluginNoticesOf.set(IDS.bass, [
      { slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'pluginStateNotRead', reason: 'no answer in 5 s' },
      { slotId: IDS.slotBassSynth, ownerId: IDS.bass, code: 'somethingNew', reason: 'it hums' },
    ]);
    const r = await CORE_TRANSPORT_TOOL_HANDLERS.arrangement_export({ path: dir, name: 'Song', outputs: ['mix', 'stems'] });
    const j = await job((r as { jobId?: string }).jobId ?? (r.changes as { jobId?: string }).jobId);
    const summary = readExportSummary(j.result);
    if (!summary) throw new Error('no report');
    expect(summaryWarnings(summary).map(({ text }) => text)).toEqual(expect.arrayContaining([
      '"TAL-BassLine-101" on "Bass" did not answer in time, so the last change you made in it may be missing from the file. Export again to include it.',
      expect.stringMatching(/"TAL-BassLine-101" on "Bass": plugin advisory \(somethingNew\): it hums/),
    ]));
  });

  it('an export whose stems are already fresh renders nothing and adds no plugin warning', async () => {
    fake.pluginNoticesOf.clear();
    const r = await CORE_TRANSPORT_TOOL_HANDLERS.arrangement_export({ path: dir, name: 'Song', outputs: ['mix'] }); // J10: no master (no audio tool here)
    const j = await job((r as { jobId?: string }).jobId ?? (r.changes as { jobId?: string }).jobId);
    const ch = (j.result as { changes: Record<string, unknown> }).changes;
    expect((ch.warnings as string[]).filter((w) => w.startsWith('PLUGIN_BYPASSED'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The session: live notices kept on the open project, told once, cleared when resolved
// ---------------------------------------------------------------------------------------------------------------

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

describe('the session keeps the live notices on the open core project', () => {
  let scratch: string;
  let library: LibraryIndex;
  let toasts: CoreSessionToast[];
  let engine: TranscriptEngine;
  let doc: Record<string, unknown>;

  const notResolved: Ev = { name: 'projectNotice', params: { kind: 'pluginNotResolved', slotId: SLOT, ownerId: BASS, code: 'notInScanRecord', reason: 'Diva (VST3) is not in the scan record; rescan' } };
  const zones = (n: number): Ev => ({
    name: 'projectNotice',
    params: { kind: 'zoneOverBudget', reason: 'budget', zones: n > 0 ? [{ trackId: DRUMS, slotId: SAMPLER, sample: 'audio/x.wav', reason: 'budget' }] : [], unwiredBytes: n, budget: 256 * MB },
  });

  function open(snapshotEvents: Ev[], openEvents: Ev[] = []): Promise<unknown> {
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
      now: () => new Date(Date.parse('2026-11-11T12:00:00Z')),
      log: () => undefined,
      warn: () => undefined,
      noticeNames: () => {
        const parsed = parseCoreSnapshot({ seq: 4, committed: { generation: 3, lastSeq: 4 }, mode: 'readWrite', readOnly: null, undo: { depth: 0, redoDepth: 0 }, session: {}, stale: {}, project: doc }, 0);
        return parsed.ok ? noticeNamesOf(parsed.value.project, (s) => defaultSlotName(s)) : null;
      },
    };
    setCoreProjectSessionDeps(deps);
    return openCoreProject({ kind: 'core', path: pkgDir });
  }

  beforeEach(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 's533-session-')));
    fs.mkdirSync(path.join(scratch, 'home'), { recursive: true });
    library = new LibraryIndex(path.join(scratch, 'library.db'));
    toasts = [];
    doc = model(true);
    _resetCoreProjectSessionForTests();
  });
  afterEach(() => {
    _resetCoreProjectSessionForTests();
    library.close();
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('the notices the core sends between the open\'s reply and the adopted snapshot are not lost (it never resends them)', async () => {
    const r = await open([notResolved, zones(1)]);
    expect(r).toMatchObject({ success: true });
    const cur = getCurrentCoreProject();
    expect(cur?.playbackIssues?.map((i) => i.key)).toEqual([`pluginNotResolved:${SLOT}`, 'zoneOverBudget']);
    expect(toasts.map((t) => t.title)).toEqual(expect.arrayContaining(['Plugin missing', 'Some samples are silent']));
    expect(toasts.find((t) => t.title === 'Plugin missing')?.message).toMatch(/^"Diva" on "Bass" wasn't found on this Mac/);
    expect(toasts.find((t) => t.title === 'Some samples are silent')?.message).toMatch(/^The sampler on "Drums" won't play live/);
  });

  it('the notices sent with the open\'s own reply chunk are kept too (events attached before the open)', async () => {
    await open([], [notResolved]);
    expect(getCurrentCoreProject()?.playbackIssues?.map((i) => i.key)).toEqual([`pluginNotResolved:${SLOT}`]);
  });

  it('after the open: told once per state change; the header line; an empty zone set clears it', async () => {
    await open([]);
    expect(getCurrentCoreProject()?.playbackIssues ?? []).toEqual([]);
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.playback).toBeNull();
    engine.emit(zones(1));
    engine.emit(zones(1));
    expect(toasts.filter((t) => t.title === 'Some samples are silent')).toHaveLength(1);
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.playback).toMatchObject({ title: 'Some samples are silent', severity: 'warning' });
    engine.emit(notResolved);
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.playback?.title).toBe('2 playback notices');
    engine.emit(zones(0));
    expect(getCurrentCoreProject()?.playbackIssues?.map((i) => i.key)).toEqual([`pluginNotResolved:${SLOT}`]);
    expect(toasts).toHaveLength(2);
    // The notice history keeps them as sent.
    expect(getCurrentCoreProject()?.notices.map((n) => n.kind)).toEqual(['zoneOverBudget', 'zoneOverBudget', 'pluginNotResolved', 'zoneOverBudget']);
  });

  it('more audio than stays in memory: 83 notices are one line in the header, no toast, and one entry in the history', async () => {
    await open([]);
    const over = (unwiredBytes: number) => ({ ...notResolved, params: { kind: 'audioOverBudget', unwiredBytes, budget: 512 } });
    engine.emit(notResolved);
    for (let i = 1; i <= 83; i += 1) engine.emit(over(i));
    expect(toasts).toHaveLength(1);
    expect(getCurrentCoreProject()?.playbackIssues).toHaveLength(2);
    expect(getCurrentCoreProject()?.notices.map((n) => [n.kind, n.unwiredBytes])).toEqual([['pluginNotResolved', undefined], ['audioOverBudget', 83]]);
    engine.emit(over(0));
    expect(getCurrentCoreProject()?.playbackIssues?.map((i) => i.kind)).toEqual(['pluginNotResolved']);
  });

  it('a plugin issue clears once its slot is gone from the document (at the next commit, and in the header at once)', async () => {
    await open([]);
    engine.emit(notResolved);
    expect(getCurrentCoreProject()?.playbackIssues).toHaveLength(1);
    doc = model(false); // the user removed the plugin
    expect(coreBindingState(getCurrentCoreProject()!, true).boundProject.playback).toBeNull();
    engine.emit({ name: 'projectCommitted', params: { generation: 4, lastSeq: 5 } });
    expect(getCurrentCoreProject()?.playbackIssues).toEqual([]);
  });

  it('a notice with no project open and none opening is dropped, as before', async () => {
    await open([]);
    _resetCoreProjectSessionForTests();
    engine.emit(notResolved);
    expect(getCurrentCoreProject()).toBeNull();
  });
});
