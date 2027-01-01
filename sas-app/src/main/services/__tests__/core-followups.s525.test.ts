/**
 * @jest-environment node
 *
 * S-525 (the S-522 red team's follow-ups, reviews/s522-red-team-2026-11-10.md) on projects of the Rust core, against
 * the S4 fake core (the document) and the S-522 fake transport (the core's arrangement / render wire):
 *   - S-4: two exports cannot race (a synchronous single-flight per export); a render's marker is cleared only by its
 *     own job;
 *   - S-5: Cancel during the stems phase stops between layers, ends the job CANCELLED, sends no renderStart; Cancel
 *     during the render cancels the core job and removes the folder;
 *   - S-6: a render that stays `running` past the deadline is cancelled, the job fails in words, the folder goes;
 *   - S-8: the pane's Play never plays silent without a word (STEMS_PENDING, or the silent layers named);
 *   - NIT-2: a stem labelled "Mix" never takes the mix's file.
 * No engine, no DB.
 */
import { writeFloatWavSync } from '../arranger/__tests__/stempack-fixtures';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('electron', () => ({
  ipcMain: { handle: (): void => undefined, on: (): void => undefined, removeHandler: (): void => undefined },
}));

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { everySceneOnce, FakeCoreTransport } from './fixtures/core-s522-fake-transport';
import { IDS } from './fixtures/core-s3-transcripts';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreTrack } from '../core-document';
import { _setCoreArrangementClientForTests, _setCoreArrangementListingForTests, arrangementListing } from '../core-arrangement-doc';
import { _setCoreTransportBroadcastForTests, _setCoreTransportEngineForTests, cueCoreArrangement, layersNeedingStems, runCoreRender, runningCoreRenderJobId, type CoreArrangementState } from '../core-arrangement-transport';
import {
  CORE_TRANSPORT_TOOL_HANDLERS,
  _setCoreExportTimingForTests,
  ensureCoreStems,
  makeExportFileNamer,
  runningCoreExportJobId,
} from '../../tools/core/core-transport-handlers';
import {
  _setCorePlayBroadcastForTests,
  _setCorePlayLockForTests,
  coreIpcPlay,
  coreIpcStop,
  PLAY_WAITS_FOR_STEMS_WORDS,
  silentLayersWords,
  STEMS_PENDING_WORDS,
} from '../core-arrangement-ipc';
import { PLAY_CANCELLED } from '../play-cancelled';
import { JobManager } from '../job-manager';
import { configureTransitionRenderLock, resetTransitionRenderLockForTests } from '../transition-render-lock';

const ARR = '77777777-7777-4777-8777-777777777777';
const H = CORE_TRANSPORT_TOOL_HANDLERS;
const passLock = <T,>(fn: () => Promise<T>): Promise<T> => fn();

let fake: FakeCoreTransport;
let outDir: string;

function target(): { projectId: string; arrangementId: string; doc: NonNullable<ReturnType<typeof activeCoreDocument>>['doc'] } {
  const d = activeCoreDocument();
  if (!d) throw new Error('no doc');
  return { projectId: d.state.id, arrangementId: ARR, doc: d.doc };
}

function jobIdOf(r: { changes?: unknown }): string {
  return String((r.changes as { jobId?: string }).jobId);
}

async function job(id: string): Promise<{ status: string; result?: unknown; error?: string }> {
  const end = Date.now() + 5000;
  for (;;) {
    const j = JobManager.getInstance().getJob(id);
    if (j && (j.status === 'completed' || j.status === 'failed')) return j;
    if (Date.now() > end) throw new Error(`job ${id} did not finish`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function until(cond: () => boolean): Promise<void> {
  const end = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 2));
  }
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  installFakeCore(new FakeCore());
  _setCoreArrangementListingForTests(() => [arrangementListing(ARR)]);
  _setCoreArrangementClientForTests(everySceneOnce);
  fake = new FakeCoreTransport(() => activeCoreDocument()?.doc ?? null);
  fake.arrangements.add(ARR);
  // S-844: an export reports only outputs whose completion receipt names a real file it planned; the fake core writes
  // each output when it answers `done`, as the core does.
  fake.onOutputWritten = (p: string): void => writeFloatWavSync(p, new Float32Array(2), 2, 48_000);
  _setCoreTransportEngineForTests(fake);
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 's525-out-'));
});

afterEach(() => {
  _setCorePlayLockForTests(null);
  _setCorePlayBroadcastForTests(null);
  _setCoreExportTimingForTests(null);
  _setCoreTransportEngineForTests(null);
  _setCoreArrangementListingForTests(null);
  _setCoreArrangementClientForTests(null);
  uninstallFakeCore();
  fs.rmSync(outDir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('S-4: one core export at a time, a marker per job', () => {
  it('two exports started in the same tick: one runs, the other is EXPORT_RUNNING; a later one may start', async () => {
    const [a, b] = await Promise.all([H.arrangement_export({ path: outDir, outputs: ['mix'] }), H.arrangement_export({ path: outDir, outputs: ['mix'] })]);
    const ran = [a, b].filter((r) => r.success);
    const refused = [a, b].filter((r) => !r.success);
    expect(ran).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ error: 'EXPORT_RUNNING' });
    const id = jobIdOf(ran[0]);
    expect(runningCoreExportJobId()).toBe(id);
    expect((await job(id)).status).toBe('completed');
    expect(runningCoreExportJobId()).toBeNull();
    const again = await H.arrangement_export({ path: outDir, outputs: ['mix'] });
    expect(again.success).toBe(true);
    expect((await job(jobIdOf(again))).status).toBe('completed');
  });

  it('a render job clears only its own marker: the one still polled stays the running render', async () => {
    expect((await cueCoreArrangement(ARR)).ok).toBe(true);
    const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 1));
    fake.runningPolls = 1_000_000;
    const c1 = new AbortController();
    const c2 = new AbortController();
    const first = runCoreRender({ outputs: [{ path: path.join(outDir, 'a.wav') }] }, { sleep: tick, signal: c1.signal });
    const second = runCoreRender({ outputs: [{ path: path.join(outDir, 'b.wav') }] }, { sleep: tick, signal: c2.signal });
    await until(() => fake.methods().filter((m) => m === 'arrangement.renderStart').length === 2);
    c1.abort();
    const a = await first;
    expect(a.ok && a.data.status).toBe('cancelled');
    if (!a.ok) return;
    const still = runningCoreRenderJobId();
    expect(still).not.toBeNull();
    expect(still).not.toBe(a.data.jobId);
    c2.abort();
    const b = await second;
    expect(b.ok && b.data.status).toBe('cancelled');
    expect(runningCoreRenderJobId()).toBeNull();
  });
});

describe('an export while the arranger still renders its layers in the background', () => {
  let release: () => void = () => undefined;
  let background: Promise<void>;
  beforeEach(() => {
    const lock = configureTransitionRenderLock({
      deckController: { stopCueDeck: async () => undefined, stopMainDeck: async () => undefined },
    });
    background = lock.withLock(() => new Promise<void>((resolve) => (release = resolve)), { kind: 'arrangement-prep', silent: true });
  });
  afterEach(async () => {
    release();
    await background;
    resetTransitionRenderLockForTests();
  });

  it('waits for them, then exports', async () => {
    const id = jobIdOf(await H.arrangement_export({ path: outDir, outputs: ['mix'] }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(JobManager.getInstance().getJob(id)?.status).toBe('running');
    expect(fake.methods()).not.toContain('scene.renderOnly');
    release();
    expect((await job(id)).status).toBe('completed');
  });

  it('can be cancelled while it waits', async () => {
    const id = jobIdOf(await H.arrangement_export({ path: outDir, outputs: ['mix'] }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await H.arrangement_export_cancel({})).success).toBe(true);
    expect((await job(id)).error).toMatch(/^CANCELLED/);
    expect(fake.methods()).not.toContain('arrangement.renderStart');
  });
});

describe('S-5: Cancel reaches every phase', () => {
  it('during the stems: no further layer, no renderStart, the job ends CANCELLED, no folder', async () => {
    let once = false;
    fake.afterRender = async (): Promise<void> => {
      if (once) return;
      once = true;
      const c = await H.arrangement_export_cancel({});
      expect(c).toMatchObject({ success: true, changes: { cancelled: true } });
    };
    const r = await H.arrangement_export({ path: outDir, outputs: ['mix', 'stems'] });
    const j = await job(jobIdOf(r));
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/^CANCELLED: the export was cancelled while the layer stems rendered/);
    expect(fake.methods().filter((m) => m === 'scene.renderOnly')).toHaveLength(1);
    expect(fake.methods()).not.toContain('arrangement.renderStart');
    expect(fs.readdirSync(outDir)).toEqual([]);
    expect(runningCoreExportJobId()).toBeNull();
  });

  it('during the render: the core job is cancelled, the job ends CANCELLED, the folder is removed', async () => {
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
    fake.runningPolls = 1_000_000;
    _setCoreExportTimingForTests({ pollMs: 1 });
    const r = await H.arrangement_export({ path: outDir, outputs: ['mix'] });
    await until(() => fake.methods().includes('arrangement.renderStatus'));
    expect(fs.readdirSync(outDir)).toHaveLength(1);
    const c = await H.arrangement_export_cancel({ jobId: jobIdOf(r) });
    expect(c).toMatchObject({ success: true, changes: { cancelled: true, jobId: jobIdOf(r) } });
    const j = await job(jobIdOf(r));
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/^CANCELLED/);
    expect(fake.methods().filter((m) => m === 'arrangement.renderCancel')).toHaveLength(1);
    expect(fs.readdirSync(outDir)).toEqual([]);
  });

  it('a cancel naming another job is refused; nothing running says so', async () => {
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
    fake.runningPolls = 1_000_000;
    _setCoreExportTimingForTests({ pollMs: 1 });
    const r = await H.arrangement_export({ path: outDir, outputs: ['mix'] });
    expect(await H.arrangement_export_cancel({ jobId: 'job-nope' })).toMatchObject({ success: false, error: 'EXPORT_NOT_RUNNING' });
    await H.arrangement_export_cancel({});
    await job(jobIdOf(r));
    expect(await H.arrangement_export_cancel({})).toMatchObject({ success: true, changes: { cancelled: false } });
  });
});

describe('S-6: the render poll has a deadline', () => {
  it('a render still running past it: cancelled on the core, the job fails in words, no folder is left', async () => {
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
    fake.runningPolls = 1_000_000;
    _setCoreExportTimingForTests({ pollMs: 1, deadlineMs: 40 });
    const r = await H.arrangement_export({ path: outDir, outputs: ['mix'] });
    const j = await job(jobIdOf(r));
    expect(j.status).toBe('failed');
    expect(j.error).toMatch(/^The render did not finish within 1 minute; it was cancelled and nothing was exported/);
    expect(fake.methods()).toContain('arrangement.renderCancel');
    expect(fs.readdirSync(outDir)).toEqual([]);
    expect(runningCoreRenderJobId()).toBeNull();
    expect(runningCoreExportJobId()).toBeNull();
  });

  it('runCoreRender alone: RENDER_TIMEOUT on a fake clock', async () => {
    expect((await cueCoreArrangement(ARR)).ok).toBe(true);
    fake.runningPolls = 1_000_000;
    let t = 0;
    const r = await runCoreRender({ outputs: [{ path: path.join(outDir, 'x.wav') }] }, { sleep: async () => undefined, now: () => (t += 1000), deadlineMs: 5000 });
    expect(r).toMatchObject({ ok: false, errorCode: 'RENDER_TIMEOUT' });
    expect(fake.methods().filter((m) => m === 'arrangement.renderCancel')).toHaveLength(1);
  });
});

describe('S-8: the pane Play on the core never plays silent without a word', () => {
  it('S-912 r2: no layer has a stem: Play renders them first, then plays (one action), saying it waits', async () => {
    const pushed: unknown[] = [];
    _setCorePlayBroadcastForTests((channel, payload) => pushed.push({ channel, payload }));
    const r = await coreIpcPlay();
    expect(r).toEqual({ ok: true, data: true });
    const m = fake.methods();
    expect(m.filter((x) => x === 'scene.renderOnly').length).toBeGreaterThan(0);
    expect(m.lastIndexOf('scene.renderOnly')).toBeLessThan(m.indexOf('arrangement.play'));
    expect(pushed).toContainEqual({ channel: 'arrangement:playback-event', payload: { type: 'play-pending', message: PLAY_WAITS_FOR_STEMS_WORDS } });
  });

  it('no layer could be rendered: refused STEMS_PENDING with the way to try again; nothing plays', async () => {
    fake.failAllRenders = true;
    const r = await coreIpcPlay();
    expect(r).toMatchObject({ ok: false, errorCode: 'STEMS_PENDING', userMessage: STEMS_PENDING_WORDS });
    expect(fake.methods()).not.toContain('arrangement.play');
  });

  it('some layers have no stem (their render fails again): it plays and names them', async () => {
    fake.failRenderOf = IDS.bass;
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
    const name = findCoreTrack(target().doc.project, IDS.bass)?.track.name ?? '';
    expect(name).not.toBe('');
    fake.failRenderOf = IDS.bass;
    const r = await coreIpcPlay();
    expect(r).toEqual({ ok: true, data: true, userMessage: silentLayersWords([name]) });
    expect((r as { userMessage: string }).userMessage).toContain(`"${name}"`);
    expect(fake.methods()).toContain('arrangement.play');
  });

  it('every layer has a stem: plain true, no words, nothing rendered by Play', async () => {
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
    const renders = fake.methods().filter((x) => x === 'scene.renderOnly').length;
    expect(await coreIpcPlay()).toEqual({ ok: true, data: true });
    expect(fake.methods().filter((x) => x === 'scene.renderOnly').length).toBe(renders);
  });

  it('a held render lock that is not the stems job (an export) is the core\'s own refusal, in its words', async () => {
    fake.lockHolders = 1;
    expect(await coreIpcPlay()).toMatchObject({ ok: false, errorCode: 'ARRANGEMENT_RENDER_LOCKED' });
  });

  /** The app's lock held by the arrangement's stems job (Render stale / arrangement_start), as Steve's log showed. */
  function heldPrepLock(): { release: () => void } {
    let held = true;
    let wake: (() => void) | null = null;
    fake.lockHolders = 1;
    _setCorePlayLockForTests(async () => ({
      kind: () => (held ? 'arrangement-prep' : null),
      whenReleased: () => (held ? new Promise<boolean>((r) => (wake = () => r(true))) : Promise.resolve(true)),
    }));
    return {
      release: (): void => {
        held = false;
        fake.lockHolders = 0;
        wake?.();
      },
    };
  }

  it('S-912 r2: Play pressed while the stems job renders waits for it, then plays (never ARRANGEMENT_RENDER_LOCKED)', async () => {
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
    const lock = heldPrepLock();
    const pushed: unknown[] = [];
    _setCorePlayBroadcastForTests((channel, payload) => pushed.push({ channel, payload }));
    const play = coreIpcPlay();
    await until(() => pushed.length > 0);
    expect(fake.methods()).not.toContain('arrangement.play');
    lock.release();
    expect(await play).toEqual({ ok: true, data: true });
    expect(fake.methods().filter((x) => x === 'arrangement.play')).toHaveLength(1);
  });

  it('S-912 r2: Stop while Play waits for the stems job cancels it: PLAY_CANCELLED, no arrangement.play', async () => {
    const lock = heldPrepLock();
    const pushed: unknown[] = [];
    _setCorePlayBroadcastForTests((channel, payload) => pushed.push({ channel, payload }));
    const play = coreIpcPlay();
    await until(() => pushed.length > 0);
    await coreIpcStop(false);
    lock.release();
    expect(await play).toMatchObject({ ok: false, errorCode: PLAY_CANCELLED });
    expect(fake.methods()).not.toContain('arrangement.play');
  });

  it('S-912 r2 (headless): arrangement_play while arrangement_start\'s job renders waits for it, then plays', async () => {
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
    const lock = heldPrepLock();
    let done = false;
    const play = H.arrangement_play({}).then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    lock.release();
    expect((await play).success).toBe(true);
  });

  it('the words cap the list', () => {
    expect(silentLayersWords([])).toBeNull();
    expect(silentLayersWords(['a', 'b', 'c', 'd', 'e', 'f', 'g'])).toBe(
      '7 layers have no stem yet and play silent: "a", "b", "c", "d", "e" and 2 more. Press Render stale in the arrangement header (agents: arrangement_start) to render them.'
    );
  });
});

describe('a layer that this computer cannot play', () => {
  const renders = (): number => fake.methods().filter((x) => x === 'scene.renderOnly').length;
  beforeEach(async () => {
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
  });

  it.each([['tooLong', /too long .*Make the scene shorter/], ['noRoom', /memory .*scenes shorter/], ['unreadable', /could not read .*open the project again/]])('%s: Play names it and says what helps, and renders nothing', async (cause, words) => {
    fake.causeOf.set(IDS.bass, cause);
    const before = renders();
    const r = (await coreIpcPlay()) as { ok: boolean; userMessage: string };
    expect(r.ok).toBe(true);
    expect(r.userMessage).toMatch(words);
    expect(r.userMessage).toContain(`"${findCoreTrack(target().doc.project, IDS.bass)?.track.name}" is silent: `);
    expect(r.userMessage).not.toMatch(/Render stale/);
    expect(renders()).toBe(before);
    expect(fake.methods()).toContain('arrangement.play');
    expect((await H.arrangement_status({})).changes).toMatchObject({ stems: { missing: 0, stale: 0, upToDate: true }, warnings: [r.userMessage] });
  });

  it('it is rendered again after its notes change, and for a cause that a render mends', async () => {
    const cued = async (): Promise<CoreArrangementState> => {
      const r = await cueCoreArrangement(ARR);
      if (!r.ok) throw new Error(r.error);
      return r.data;
    };
    fake.causeOf.set(IDS.bass, 'tooLong');
    expect(layersNeedingStems(await cued())).toEqual([]);
    fake.touch(IDS.bass);
    expect(layersNeedingStems(await cued())).toMatchObject([{ trackId: IDS.bass }]);
    expect((await ensureCoreStems(target(), undefined, passLock)).ok).toBe(true);
    for (const cause of ['fileNotFound', 'damaged', 'otherSampleRate', 'notRendered', 'aWordOfTomorrow']) {
      fake.causeOf.set(IDS.bass, cause);
      expect(layersNeedingStems(await cued())).toMatchObject([{ trackId: IDS.bass, why: 'missing' }]);
    }
  });

  it.each(['tooLong', 'noRoom'])('%s: it is in the export all the same, and Play still says that it is silent', async (cause) => {
    fake.causeOf.set(IDS.bass, cause);
    fake.exportsFromDisk = true;
    const done = await job(jobIdOf(await H.arrangement_export({ path: outDir, outputs: ['mix'] })));
    expect(done).toMatchObject({ status: 'completed' });
    expect(fs.readdirSync(outDir)).not.toEqual([]);
    expect(((await coreIpcPlay()) as { userMessage: string }).userMessage).toMatch(/ is silent: /);
  });

  it('a file that cannot be read stops the export before a folder is made', async () => {
    fake.causeOf.set(IDS.bass, 'unreadable');
    const done = await job(jobIdOf(await H.arrangement_export({ path: outDir, outputs: ['mix'] })));
    expect(done).toMatchObject({ status: 'failed', error: expect.stringMatching(/cannot be exported: this computer could not read its file.*Nothing was exported\.$/) });
    expect(fs.readdirSync(outDir)).toEqual([]);
    expect(fake.methods()).not.toContain('arrangement.renderStart');
  });

  it('an arrangement that got shorter than its loop loops no more, and the page hears it', async () => {
    const heard: unknown[] = [];
    _setCoreTransportBroadcastForTests((_channel, payload) => { heard.push(payload); });
    try {
      expect((await cueCoreArrangement(ARR)).ok).toBe(true);
      fake.cued!.loopEnd = 1;
      expect(await cueCoreArrangement(ARR)).toMatchObject({ ok: true, data: { loopRange: { endFrame: 1 } } });
      expect(heard).toEqual([]);
      fake.cued!.loopEnd = Number.MAX_SAFE_INTEGER;
      expect(await cueCoreArrangement(ARR)).toMatchObject({ ok: true, data: { loopRange: null } });
      expect(heard).toEqual([{ type: 'loop-cleared' }]);
    } finally { _setCoreTransportBroadcastForTests(null); }
  });

  it('a render that the engine refuses says why, by the cause and not by its words', async () => {
    expect((await cueCoreArrangement(ARR)).ok).toBe(true);
    const refused = async (cause: string): Promise<unknown> => {
      fake.causeOf.set(IDS.bass, cause);
      return runCoreRender({ outputs: [{ path: path.join(outDir, 'a.wav') }] });
    };
    expect(await refused('unreadable')).toMatchObject({ ok: false, errorCode: 'STEMS_MISSING', error: expect.stringMatching(/cannot be exported: this computer could not read/) });
    expect(await refused('noRoom')).toMatchObject({ ok: false, error: 'In the words of the engine' });
    expect(await refused('damaged')).toMatchObject({ ok: false, error: expect.stringMatching(/made again\. Press Play/) });
  });
});

describe('NIT-2: the mix keeps its own file name', () => {
  const safe = (s: string): string => s.replace(/[/\\:]/g, '-').trim();
  it('a stem labelled Mix (any case) gets a numbered name, never the mix path', () => {
    const n = makeExportFileNamer('/out', 'Song', true, safe);
    expect(n.mixPath).toBe(path.join('/out', 'Song Mix.wav'));
    expect(n.fileOf('Mix')).toBe(path.join('/out', 'Song Mix 2.wav'));
    expect(n.fileOf('mix')).toBe(path.join('/out', 'Song mix 3.wav'));
    expect(n.fileOf('Drums')).toBe(path.join('/out', 'Song Drums.wav'));
    expect(n.fileOf('Drums')).toBe(path.join('/out', 'Song Drums 2.wav'));
  });

  it('without the mix, a stem may be called Mix', () => {
    expect(makeExportFileNamer('/out', 'Song', false, safe).fileOf('Mix')).toBe(path.join('/out', 'Song Mix.wav'));
  });
});
