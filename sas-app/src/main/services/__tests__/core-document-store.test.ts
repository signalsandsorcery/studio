/**
 * @jest-environment node
 *
 * S-485 (L5 S3, doc 12 §2.3; red team rework): CoreDocumentStore, driven by recorded-shape core transcripts
 * (fixtures/core-s3-transcripts.ts). A transcript is played in wire order: an `event` line is delivered to the store;
 * a `reply` line answers the store's oldest open request, and it is a test failure for the store to have no request
 * open then (it read less than it must) or to leave one open at the end (it read more). Timers are fake and fired by
 * hand (`fireTimers`).
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import {
  BEHIND_BACKSTOP_MAX_MS,
  BEHIND_BACKSTOP_MS,
  FAILED_READ_MAX_MS,
  MAX_BACKSTOP_ROUNDS,
  MAX_BUFFERED_EVENTS,
  CLIP_FETCH_CHUNK,
  CoreDocumentStore,
  FAILED_READ_BASE_MS,
  MAX_CACHED_CLIPS,
  MAX_FAILED_READ_RETRIES,
  MAX_NO_PROGRESS_READS,
  MAX_PENDING,
  type CoreDocumentChange,
} from '../core-document-store';
import type { CoreCallResult } from '../core-project-client';
import {
  IDS,
  PROJECT_REF_ID,
  SCOPE,
  TRANSCRIPT_THREE_ACTORS,
  clipsReply,
  intentApplied,
  preC8aProject,
  snapshot,
  songProject,
  withName,
  withTrackLevel,
  type TranscriptLine,
} from './fixtures/core-s3-transcripts';

type Request = { method: 'project.snapshot' | 'project.clips'; params: unknown; answer: (r: CoreCallResult<unknown>) => void };
type Timer = { fn: () => void; ms: number; cancelled: boolean };

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class Harness {
  readonly requests: Request[] = [];
  readonly changes: CoreDocumentChange[] = [];
  readonly warnings: string[] = [];
  readonly timers: Timer[] = [];
  readonly store: CoreDocumentStore;
  now = 1_700_000_000_000;

  constructor() {
    this.store = new CoreDocumentStore({
      fetchSnapshot: () => new Promise((answer) => this.requests.push({ method: 'project.snapshot', params: {}, answer })),
      fetchClips: (clipIds: string[]) => new Promise((answer) => this.requests.push({ method: 'project.clips', params: { clipIds }, answer })),
      emit: (c: CoreDocumentChange) => this.changes.push(c),
      now: () => this.now,
      warn: (m: string) => this.warnings.push(m),
      setTimer: (fn: () => void, ms: number) => {
        const t: Timer = { fn, ms, cancelled: false };
        this.timers.push(t);
        return () => {
          t.cancelled = true;
        };
      },
    });
  }

  open(seq: number = 3, project: Record<string, unknown> = songProject()): void {
    const r = this.store.reset(snapshot({ seq, project }), PROJECT_REF_ID);
    expect(r.ok).toBe(true);
  }

  /** The timers armed and not cancelled or fired. */
  live(): Timer[] {
    return this.timers.filter((t) => !t.cancelled);
  }

  /** Fire every live timer (each once). */
  async fireTimers(): Promise<number[]> {
    const due = this.live();
    for (const t of due) t.cancelled = true;
    for (const t of due) t.fn();
    await flush();
    return due.map((t) => t.ms);
  }

  async play(lines: readonly TranscriptLine[]): Promise<void> {
    for (const line of lines) {
      if (line.dir === 'event') {
        this.store.handleEvent(line.method.replace(/^event\./, ''), line.params);
      } else {
        const req = this.requests.shift();
        expect(req?.method).toBe(line.method);
        if (!req) return;
        req.answer('result' in line ? { ok: true, data: line.result } : { ok: false, ...line.error });
      }
      await flush();
    }
  }

  async event(name: string, params: Record<string, unknown>): Promise<void> {
    await this.play([{ dir: 'event', method: `event.${name}`, params }]);
  }

  async reply(method: 'project.snapshot' | 'project.clips', result: Record<string, unknown>): Promise<void> {
    await this.play([{ dir: 'reply', method, result }]);
  }

  async failRead(errorCode: string = 'RPC_TIMEOUT'): Promise<void> {
    await this.play([{ dir: 'reply', method: 'project.snapshot', error: { errorCode, error: 'x' } }]);
  }
}

let h: Harness;
beforeEach(() => {
  h = new Harness();
});

describe('CoreDocumentStore: open', () => {
  it('holds the open snapshot, parsed', () => {
    h.open(3);
    const doc = h.store.getDocument();
    expect(doc?.seq).toBe(3);
    expect(doc?.project.name).toBe('Song');
    expect(doc?.project.decks[0]?.scenes.map((s) => s.name)).toEqual(['Verse', 'Chorus', 'Verse to Chorus']);
    expect(doc?.session.decks['loop-a'].activeSceneId).toBe(IDS.verse);
    expect(doc?.project.decks[0]?.scenes[2]?.kind).toEqual({ type: 'transition', from: IDS.verse, to: IDS.chorus });
    expect(doc?.project.decks[0]?.scenes[0]?.tracks[1]?.data).toEqual({ 'sas:drum/pattern': { ref: 'plugin-data/abc.json', blobs: [], ids: [], undo: true } });
    expect(doc?.warnings).toEqual([]);
    expect(h.requests).toEqual([]);
    expect(h.changes).toEqual([]);
  });

  it('refuses a structurally unreadable snapshot, naming the JSON path, and holds nothing', () => {
    const bad = snapshot({ seq: 1 });
    ((bad.project as { decks: Array<{ scenes: Array<Record<string, unknown>> }> }).decks[0]?.scenes[0] ?? {}).lengthBars = 'four';
    const r = h.store.reset(bad, PROJECT_REF_ID);
    expect(r).toEqual({ ok: false, error: expect.stringContaining('/project/decks/0/scenes/0/lengthBars') });
    expect(h.store.getDocument()).toBeNull();
  });

  it('S6: an unknown scene kind, deck id or meter degrades (warned once) instead of failing the open', () => {
    const p = songProject();
    const decks = p.decks as Array<Record<string, unknown> & { scenes: Array<Record<string, unknown>> }>;
    const verse = decks[0]?.scenes[0] ?? {};
    verse.kind = { type: 'interlude', from: null };
    verse.meter = { num: 7, den: 32 };
    verse.chords = { locked: false, seed: null, segments: [] };
    decks.push({ id: 'loop-c', vcaDb: 0, scenes: [] });
    h.open(1, p);
    const doc = h.store.getDocument();
    expect(doc?.project.decks[0]?.scenes[0]?.kind).toEqual({ type: 'scene', unknownKind: 'interlude' });
    expect(doc?.project.decks[2]?.id).toBe('loop-c');
    expect(doc?.warnings).toHaveLength(3);
    expect(h.warnings.filter((w) => w.includes('interlude'))).toHaveLength(1);
    h.open(1, p);
    expect(h.warnings.filter((w) => w.includes('interlude'))).toHaveLength(1);
  });

  it('reads a pre-C-8a core (no meta, chords, key, kind, data) as empty values', () => {
    h.open(1, preC8aProject());
    const verse = h.store.getDocument()?.project.decks[0]?.scenes[0];
    expect(verse?.chords).toEqual({ locked: false, seed: null, segments: [] });
    expect(verse?.key).toBeNull();
    expect(verse?.kind).toEqual({ type: 'scene' });
  });

  it('ignores every event while no project is held and no open is under way', async () => {
    await h.event('intentApplied', intentApplied(1, []));
    await h.event('sceneActivated', { sceneId: IDS.verse });
    expect(h.requests).toEqual([]);
  });

  it('S1c: events that land before the open\'s snapshot is held are buffered and replayed by seq', async () => {
    h.store.beginOpen();
    // In one chunk with the snapshot reply, the next intents arrive first (out of order here on purpose).
    h.store.handleEvent('intentApplied', intentApplied(5, [SCOPE.trackLevel(IDS.bass)], 'agent:r'));
    h.store.handleEvent('intentApplied', intentApplied(4, [SCOPE.trackLevel(IDS.bass)], 'user'));
    h.store.handleEvent('intentApplied', intentApplied(3, [SCOPE.trackLevel(IDS.bass)], 'user')); // in the snapshot
    expect(h.requests).toEqual([]);
    h.open(3);
    await flush();
    expect(h.requests.map((r) => r.method)).toEqual(['project.snapshot']);
    await h.reply('project.snapshot', snapshot({ seq: 5, project: withTrackLevel(-2) }));
    expect(h.changes).toEqual([
      { projectId: PROJECT_REF_ID, seq: 5, fromSeq: 3, scope: [SCOPE.trackLevel(IDS.bass)], actor: 'agent:r', actors: ['user', 'agent:r'], reason: 'intent' },
    ]);
    expect(h.warnings.some((w) => w.includes('gap'))).toBe(false);
  });

  it('N-3: an unknown document mode opens read-only with a warning', () => {
    const r = h.store.reset({ ...snapshot({ seq: 1 }), mode: 'archive' }, PROJECT_REF_ID);
    expect(r.ok).toBe(true);
    expect(h.store.getDocument()?.mode).toBe('readOnly');
    expect(h.warnings.some((w) => w.includes("unknown document mode 'archive'"))).toBe(true);
  });

  it('N-2 / M-d: a buffer that overflows during the open is resynced (no fake projectLoaded)', async () => {
    h.store.beginOpen();
    for (let i = 0; i < MAX_BUFFERED_EVENTS + 5; i++) h.store.handleEvent('sceneActivated', { sceneId: IDS.verse });
    h.open(3);
    await flush();
    expect(h.warnings.some((w) => w.includes(`more than ${MAX_BUFFERED_EVENTS} events`))).toBe(true);
    expect(h.warnings.some((w) => w.includes('announced projectLoaded'))).toBe(false);
    expect(h.requests.map((r) => r.method)).toEqual(['project.snapshot']);
  });

  it('S1c: a failed open drops the buffer', async () => {
    h.store.beginOpen();
    h.store.handleEvent('intentApplied', intentApplied(9, []));
    h.store.clear();
    h.open(3);
    await flush();
    expect(h.requests).toEqual([]);
  });
});

describe('CoreDocumentStore: refresh from events', () => {
  it('three actors in a burst: one read holds all three intents; the session change gets its own', async () => {
    h.open(3);
    await h.play(TRANSCRIPT_THREE_ACTORS);
    expect(h.requests).toEqual([]);
    expect(h.changes).toEqual([
      {
        projectId: PROJECT_REF_ID,
        seq: 6,
        fromSeq: 3,
        scope: [SCOPE.trackLevel(IDS.bass), SCOPE.clipNotes(IDS.clipLead), SCOPE.trackName(IDS.lead)],
        actor: 'cli',
        actors: ['app', 'agent:run-1', 'cli'],
        reason: 'intent',
      },
      { projectId: PROJECT_REF_ID, seq: 6, fromSeq: 6, scope: ['session'], actor: null, actors: [], reason: 'session' },
    ]);
    expect(h.store.getDocument()?.project.decks[0]?.scenes[0]?.tracks[2]?.name).toBe('Lead B');
    expect(h.store.getDocument()?.session.decks['loop-a'].activeSceneId).toBe(IDS.chorus);
  });

  it('a duplicate or already-held seq triggers nothing', async () => {
    h.open(5);
    await h.event('intentApplied', intentApplied(5, [SCOPE.tempo()]));
    await h.event('intentApplied', intentApplied(2, [SCOPE.tempo()]));
    expect(h.requests).toEqual([]);
    expect(h.changes).toEqual([]);
  });

  it('an intent announced after the read was answered: the answer is behind, so it is read again', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, [SCOPE.trackLevel(IDS.bass)]));
    const req = h.requests.shift();
    req?.answer({ ok: true, data: snapshot({ seq: 4, project: withTrackLevel(-3) }) });
    h.store.handleEvent('intentApplied', intentApplied(5, [SCOPE.trackLevel(IDS.bass)]));
    await flush();
    await h.reply('project.snapshot', snapshot({ seq: 5, project: withTrackLevel(-1) }));
    expect(h.requests).toEqual([]);
    expect(h.changes.map((c) => [c.fromSeq, c.seq, c.reason])).toEqual([
      [3, 4, 'intent'],
      [4, 5, 'intent'],
    ]);
  });

  it('B1: a long burst (every answer behind, 12 in a row) ends at the last seq with nothing left open', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, [SCOPE.trackLevel(IDS.bass)]));
    for (let seq = 4; seq < 16; seq++) {
      // Each answer shares its chunk with the next fader move's event.
      const req = h.requests.shift();
      expect(req?.method).toBe('project.snapshot');
      req?.answer({ ok: true, data: snapshot({ seq, project: withTrackLevel(-seq / 2) }) });
      h.store.handleEvent('intentApplied', intentApplied(seq + 1, [SCOPE.trackLevel(IDS.bass)]));
      await flush();
    }
    await h.reply('project.snapshot', snapshot({ seq: 16, project: withTrackLevel(-8) }));
    expect(h.store.getDocument()?.seq).toBe(16);
    expect(h.store.getSeenSeq()).toBe(16);
    expect(h.requests).toEqual([]);
    expect(h.live()).toEqual([]);
    expect(h.changes.map((c) => c.seq)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  });

  it('B1: answers that advance nothing are capped, and the backstop timer reads again until caught up', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, []));
    // A core answering an old snapshot (it should not; the cap guards the app): no progress, read again, bounded.
    for (let i = 0; i < MAX_NO_PROGRESS_READS; i++) await h.reply('project.snapshot', snapshot({ seq: 3 }));
    expect(h.requests).toEqual([]);
    // Round 3 S-C: reads that hold nothing new emit nothing.
    expect(h.changes).toEqual([]);
    expect(h.live().map((t) => t.ms)).toEqual([BEHIND_BACKSTOP_MS]);
    expect(await h.fireTimers()).toEqual([BEHIND_BACKSTOP_MS]);
    await h.reply('project.snapshot', snapshot({ seq: 4 }));
    expect(h.store.getDocument()?.seq).toBe(4);
    expect(h.live()).toEqual([]);
    expect(h.requests).toEqual([]);
  });

  it('S-C / M-b: a core that never catches up: the backstop backs off, gives up, warns, and the next event resyncs', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, []));
    const delays: number[] = [];
    for (let round = 0; round <= MAX_BACKSTOP_ROUNDS; round++) {
      for (let i = 0; i < MAX_NO_PROGRESS_READS; i++) await h.reply('project.snapshot', snapshot({ seq: 3 }));
      if (round === MAX_BACKSTOP_ROUNDS) break;
      delays.push(...(await h.fireTimers()));
    }
    expect(delays).toEqual([150, 300, 600, 1200, 2400].map((d) => Math.min(d, BEHIND_BACKSTOP_MAX_MS)));
    expect(delays[0]).toBe(BEHIND_BACKSTOP_MS);
    expect(h.live()).toEqual([]);
    expect(h.requests).toEqual([]);
    expect(h.changes).toEqual([]);
    expect(h.warnings.some((w) => w.includes('accepting it'))).toBe(true);
    expect(h.store.getSeenSeq()).toBe(3);
    // The next real event resyncs (the store no longer trusts what it was told).
    await h.event('intentApplied', intentApplied(5, [SCOPE.tempo()]));
    await h.reply('project.snapshot', snapshot({ seq: 5 }));
    expect(h.changes.map((c) => [c.seq, c.reason, c.scope])).toEqual([[5, 'resync', ['*']]]);
  });

  it('a seq gap (a lost event) drops the clip cache and announces a resync', async () => {
    h.open(3);
    const read = h.store.getClips([IDS.clipBass, IDS.clipLead]);
    await flush();
    await h.reply('project.clips', clipsReply([
      { id: IDS.clipBass, notes: [[0, 48_000, 36, 100]] },
      { id: IDS.clipLead, notes: [[0, 24_000, 72, 90]] },
    ]));
    await read;
    await h.event('intentApplied', intentApplied(7, [SCOPE.trackLevel(IDS.bass)]));
    expect(h.store.peekClip(IDS.clipBass)).toBeUndefined();
    expect(h.store.peekClip(IDS.clipLead)).toBeUndefined();
    await h.reply('project.snapshot', snapshot({ seq: 7 }));
    expect(h.changes).toEqual([
      { projectId: PROJECT_REF_ID, seq: 7, fromSeq: 3, scope: ['*'], actor: 'app', actors: ['app'], reason: 'resync' },
    ]);
  });

  it('a snapshot ahead of every event seen is a resync too', async () => {
    h.open(3);
    await h.event('sceneActivated', { sceneId: IDS.chorus });
    await h.reply('project.snapshot', snapshot({ seq: 9, activeA: IDS.chorus }));
    expect(h.changes).toEqual([
      { projectId: PROJECT_REF_ID, seq: 9, fromSeq: 3, scope: ['*'], actor: null, actors: [], reason: 'resync' },
    ]);
    await h.event('intentApplied', intentApplied(9, []));
    expect(h.requests).toEqual([]);
  });

  it('never goes backwards: an older snapshot is not adopted', async () => {
    h.open(6);
    await h.event('deckStateChanged', { deckId: 'loop-a', property: 'muted', value: true });
    await h.reply('project.snapshot', snapshot({ seq: 4 }));
    await h.reply('project.snapshot', snapshot({ seq: 6 }));
    expect(h.store.getDocument()?.seq).toBe(6);
    expect(h.changes.map((c) => [c.seq, c.reason])).toEqual([[6, 'session']]);
  });

  it('S4: a snapshot of another project swaps the document as a resync (warned); later reads are ordinary', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, [SCOPE.tempo()]));
    const other = '99999999-9999-4999-8999-999999999999';
    await h.reply('project.snapshot', snapshot({ seq: 4, project: { ...songProject(), id: other } }));
    expect(h.store.getDocument()?.project.id).toBe(other);
    expect(h.changes.map((c) => c.reason)).toEqual(['resync']);
    expect(h.warnings.some((w) => w.includes(`now holds project ${other}`))).toBe(true);
    // The swapped uuid is the store's now (mutant M6: without it every later read would be a resync).
    await h.event('intentApplied', intentApplied(5, [SCOPE.tempo()]));
    await h.reply('project.snapshot', snapshot({ seq: 5, project: { ...songProject(), id: other } }));
    expect(h.changes.map((c) => c.reason)).toEqual(['resync', 'intent']);
  });

  it('S4: event.projectLoaded forces a resync read', async () => {
    h.open(3);
    await h.event('projectLoaded', {});
    expect(h.requests.map((r) => r.method)).toEqual(['project.snapshot']);
    await h.reply('project.snapshot', snapshot({ seq: 3 }));
    expect(h.changes.map((c) => c.reason)).toEqual(['resync']);
  });

  it('S-B / M-a: a foreign document at a LOWER seq is adopted; its seq space starts afresh', async () => {
    h.open(50);
    await h.event('intentApplied', intentApplied(51, [SCOPE.tempo()]));
    const other = '99999999-9999-4999-8999-999999999999';
    await h.reply('project.snapshot', snapshot({ seq: 3, project: { ...songProject(), id: other } }));
    expect(h.store.getDocument()).toMatchObject({ seq: 3, project: { id: other } });
    expect(h.store.getSeenSeq()).toBe(3);
    expect(h.changes).toEqual([{ projectId: PROJECT_REF_ID, seq: 3, fromSeq: 50, scope: ['*'], actor: null, actors: [], reason: 'resync' }]);
    // Its intents 4… are not duplicates of the old document's.
    await h.event('intentApplied', intentApplied(4, [SCOPE.tempo()]));
    await h.reply('project.snapshot', snapshot({ seq: 4, project: { ...songProject(), id: other } }));
    expect(h.changes.map((c) => [c.seq, c.reason])).toEqual([[3, 'resync'], [4, 'intent']]);
    expect(h.live()).toEqual([]);
  });

  it('S-B: projectLoaded of the same project at a lower seq swaps it in too', async () => {
    h.open(50);
    await h.event('projectLoaded', {});
    await h.reply('project.snapshot', snapshot({ seq: 2 }));
    expect(h.store.getDocument()?.seq).toBe(2);
    expect(h.store.getSeenSeq()).toBe(2);
  });

  it('session events refresh; a transportStateChanged that is not the loop range does not', async () => {
    h.open(3);
    await h.event('transportStateChanged', { property: 'playing', value: true });
    expect(h.requests).toEqual([]);
    await h.event('transportStateChanged', { property: 'loopRange', startSeconds: 0, endSeconds: 4 });
    await h.reply('project.snapshot', snapshot({ seq: 3, loopRange: { startSec: 0, endSec: 4 } }));
    expect(h.store.getDocument()?.session.loopRange).toEqual({ startSec: 0, endSec: 4 });
  });

  it('a session change during a read queues exactly one more read', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, [SCOPE.tempo()]));
    await h.event('sceneActivated', { sceneId: IDS.chorus });
    await h.event('sceneActivated', { sceneId: IDS.verse });
    await h.reply('project.snapshot', snapshot({ seq: 4, project: withName('X') }));
    await h.reply('project.snapshot', snapshot({ seq: 4, project: withName('X') }));
    expect(h.requests).toEqual([]);
  });

  it('S1a: a failed read is retried with a bounded backoff, and the pending change survives it', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, [SCOPE.tempo()], 'mcp'));
    await h.failRead();
    expect(h.store.getLastError()).toContain('RPC_TIMEOUT');
    expect(h.store.getDocument()?.seq).toBe(3);
    expect(await h.fireTimers()).toEqual([FAILED_READ_BASE_MS]);
    await h.failRead('ENGINE_BUSY');
    expect(await h.fireTimers()).toEqual([FAILED_READ_BASE_MS * 2]);
    await h.reply('project.snapshot', snapshot({ seq: 4 }));
    expect(h.changes).toEqual([
      { projectId: PROJECT_REF_ID, seq: 4, fromSeq: 3, scope: [SCOPE.tempo()], actor: 'mcp', actors: ['mcp'], reason: 'intent' },
    ]);
    expect(h.store.getLastError()).toBeNull();
    expect(h.live()).toEqual([]);
  });

  it('S1a / N-1 / M-e: past the fast retries the store keeps retrying slowly while it is behind', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, []));
    await h.failRead();
    const delays: number[] = [];
    for (let i = 0; i < MAX_FAILED_READ_RETRIES + 2; i++) {
      delays.push(...(await h.fireTimers()));
      await h.failRead();
    }
    expect(delays).toEqual([250, 500, 1000, 2000, 4000, 8000, 8000, 8000]);
    expect(FAILED_READ_MAX_MS).toBe(8000);
    expect(h.live().map((t) => t.ms)).toEqual([FAILED_READ_MAX_MS]);
    await h.fireTimers();
    await h.reply('project.snapshot', snapshot({ seq: 4 }));
    expect(h.store.getDocument()?.seq).toBe(4);
    expect(h.live()).toEqual([]);
  });

  it('a malformed answer is refused with its path, the document kept, and the read retried', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, []));
    await h.reply('project.snapshot', { ...snapshot({ seq: 4 }), seq: 'four' });
    expect(h.store.getDocument()?.seq).toBe(3);
    expect(h.store.getLastError()).toContain('/seq');
    expect(h.live().map((t) => t.ms)).toEqual([FAILED_READ_BASE_MS]);
  });

  it('M8: past MAX_PENDING noted causes the backlog folds into one resync', async () => {
    h.open(3);
    for (let seq = 4; seq < 4 + MAX_PENDING + 1; seq++) h.store.handleEvent('intentApplied', intentApplied(seq, [SCOPE.tempo()]));
    await flush();
    await h.reply('project.snapshot', snapshot({ seq: 3 + MAX_PENDING + 1 }));
    expect(h.changes).toEqual([
      { projectId: PROJECT_REF_ID, seq: 3 + MAX_PENDING + 1, fromSeq: 3, scope: ['*'], actor: null, actors: [], reason: 'resync' },
    ]);
  });

  it('close (clear) discards a read in flight; a reopened project\'s first edit reads at once', async () => {
    h.open(3);
    await h.event('intentApplied', intentApplied(4, []));
    const stale = h.requests.shift();
    h.store.clear();
    h.open(1, withName('Other'));
    await h.event('intentApplied', intentApplied(2, [SCOPE.tempo()]));
    expect(h.requests.map((r) => r.method)).toEqual(['project.snapshot']);
    stale?.answer({ ok: true, data: snapshot({ seq: 4 }) });
    await flush();
    expect(h.store.getDocument()?.seq).toBe(1);
    await h.reply('project.snapshot', snapshot({ seq: 2, project: withName('Other') }));
    expect(h.store.getDocument()?.seq).toBe(2);
    expect(h.requests).toEqual([]);
  });

  it('M9: projectCommitted moves committed forward by generation, never backwards, with no read', async () => {
    h.open(3);
    await h.event('projectCommitted', { generation: 4, lastSeq: 3 });
    expect(h.store.getDocument()?.committed).toEqual({ generation: 4, lastSeq: 3 });
    await h.event('projectCommitted', { generation: 5, lastSeq: 3 }); // same lastSeq, newer generation
    expect(h.store.getDocument()?.committed).toEqual({ generation: 5, lastSeq: 3 });
    await h.event('projectCommitted', { generation: 4, lastSeq: 9 }); // older generation
    expect(h.store.getDocument()?.committed).toEqual({ generation: 5, lastSeq: 3 });
    // A snapshot rendered before that commit does not move it back.
    await h.event('intentApplied', intentApplied(4, []));
    await h.reply('project.snapshot', snapshot({ seq: 4, generation: 1, lastSeq: 3 }));
    expect(h.store.getDocument()?.committed).toEqual({ generation: 5, lastSeq: 3 });
    expect(h.requests).toEqual([]);
  });

  it('sideFileChanged {committed: true} is announced without a read; anything else is ignored (M13)', async () => {
    h.open(3);
    await h.event('sideFileChanged', { path: 'notes.md', sha: 'ab12', committed: true, generation: 2 });
    await h.event('sideFileChanged', { path: 'notes.md', sha: 'ffff', committed: false, failed: true });
    expect(h.requests).toEqual([]);
    expect(h.changes).toEqual([
      { projectId: PROJECT_REF_ID, seq: 3, fromSeq: 3, scope: ['side:notes.md'], actor: null, actors: [], reason: 'side' },
    ]);
    expect(h.store.getSideFiles().get('notes.md')).toBe('ab12');
  });

  it('Save As: movedTo with the copy\'s snapshot adopts it (one read), under the new id', () => {
    h.open(3);
    const copy = '77777777-7777-4777-8777-777777777777';
    h.store.movedTo('core:/tmp/Copy.sasproject', snapshot({ seq: 3, project: { ...songProject(), id: copy } }));
    expect(h.store.getDocument()?.project.id).toBe(copy);
    expect(h.requests).toEqual([]);
    expect(h.changes).toEqual([
      { projectId: 'core:/tmp/Copy.sasproject', seq: 3, fromSeq: 3, scope: ['*'], actor: null, actors: [], reason: 'resync' },
    ]);
    expect(h.warnings.some((w) => w.includes('now holds project'))).toBe(false);
  });

  it('N-5: a read answered after the copy (savingAs) is not a foreign document', async () => {
    h.open(3);
    await h.event('sceneActivated', { sceneId: IDS.chorus });
    h.store.savingAs();
    await h.reply('project.snapshot', snapshot({ seq: 3, project: { ...songProject(), id: '77777777-7777-4777-8777-777777777777' } }));
    expect(h.warnings.some((w) => w.includes('now holds project'))).toBe(false);
  });

  it('Save As lets a new refresh start before an old read returns and ignores its late error', async () => {
    h.open(3);
    const old = h.store.resync();
    h.store.savingAs();
    const project = { ...songProject(), id: '77777777-7777-4777-8777-777777777777' };
    h.store.movedTo('core:/tmp/Copy.sasproject', snapshot({ seq: 3, project }));
    const next = h.store.resync();
    expect(h.requests).toHaveLength(2);
    h.requests.shift()!.answer({ ok: false, errorCode: 'ENGINE_ERROR', error: 'old transport closed' });
    await old;
    expect(h.live()).toEqual([]);
    expect(h.warnings).toEqual([]);
    await h.reply('project.snapshot', snapshot({ seq: 4, project }));
    await next;
    expect(h.store.getDocument()?.project.id).toBe(project.id);
    expect(h.store.getDocument()?.seq).toBe(4);
  });

  it('Save As preserves a queued forced refresh and edit waiter across the move', async () => {
    h.open(3);
    const old = h.store.resync();
    void h.store.resync();
    const waiting = h.store.whenAtLeast(4);
    h.store.savingAs();
    const project = { ...songProject(), id: '77777777-7777-4777-8777-777777777777' };
    h.store.movedTo('core:/tmp/Copy.sasproject', snapshot({ seq: 3, project }));
    expect(h.requests).toHaveLength(2);
    await h.reply('project.snapshot', snapshot({ seq: 9 }));
    await old;
    expect(h.store.getDocument()?.seq).toBe(3);
    await h.reply('project.snapshot', snapshot({ seq: 4, project }));
    await expect(waiting).resolves.toMatchObject({ seq: 4, project: { id: project.id } });
    expect(h.live()).toEqual([]);
    expect(h.requests).toEqual([]);
  });

  it('S-1118: a refused Save As re-arms the foreign-document check (savingAs then saveAsRefused)', async () => {
    h.open(3);
    h.store.savingAs();
    h.store.saveAsRefused();
    await h.event('sceneActivated', { sceneId: IDS.chorus });
    await h.reply('project.snapshot', snapshot({ seq: 3, project: { ...songProject(), id: '77777777-7777-4777-8777-777777777777' } }));
    expect(h.warnings.some((w) => w.includes('now holds project'))).toBe(true);
  });

  it('S-1118: saveAsRefused leaves a uuid a read adopted meanwhile alone', async () => {
    h.open(3);
    await h.event('sceneActivated', { sceneId: IDS.chorus });
    h.store.savingAs();
    const copy = { ...songProject(), id: '77777777-7777-4777-8777-777777777777' };
    await h.reply('project.snapshot', snapshot({ seq: 3, project: copy }));
    h.store.saveAsRefused();
    await h.event('sceneActivated', { sceneId: IDS.verse });
    await h.reply('project.snapshot', snapshot({ seq: 3, project: copy }));
    expect(h.warnings.some((w) => w.includes('now holds project'))).toBe(false);
  });

  it('Save As without a snapshot re-reads', async () => {
    h.open(3);
    h.store.movedTo('core:/tmp/Copy.sasproject');
    await flush();
    await h.reply('project.snapshot', snapshot({ seq: 3, project: { ...songProject(), id: '77777777-7777-4777-8777-777777777777' } }));
    expect(h.store.getProjectId()).toBe('core:/tmp/Copy.sasproject');
    expect(h.changes.map((c) => c.reason)).toEqual(['resync']);
  });
});

describe('CoreDocumentStore: whenAtLeast (S2, read-your-writes)', () => {
  it('resolves at once when held, and when a read brings the seq', async () => {
    h.open(3);
    await expect(h.store.whenAtLeast(3)).resolves.toMatchObject({ seq: 3 });
    const later = h.store.whenAtLeast(5);
    await h.event('intentApplied', intentApplied(4, []));
    const req = h.requests.shift();
    req?.answer({ ok: true, data: snapshot({ seq: 4 }) });
    h.store.handleEvent('intentApplied', intentApplied(5, []));
    await flush();
    await h.reply('project.snapshot', snapshot({ seq: 5 }));
    await expect(later).resolves.toMatchObject({ seq: 5 });
  });

  it('rejects on close and on its bound', async () => {
    h.open(3);
    const closed = h.store.whenAtLeast(9);
    h.store.clear();
    await expect(closed).rejects.toThrow('closed');
    h.open(3);
    const slow = h.store.whenAtLeast(9, 1234);
    expect(h.live().map((t) => t.ms)).toContain(1234);
    const rejected = expect(slow).rejects.toThrow('did not reach seq 9');
    await h.fireTimers();
    await rejected;
    const empty = new CoreDocumentStore({
      fetchSnapshot: () => Promise.resolve({ ok: true, data: {} }),
      fetchClips: () => Promise.resolve({ ok: true, data: {} }),
      emit: () => undefined,
      now: () => 0,
      warn: () => undefined,
    });
    await expect(empty.whenAtLeast(1)).rejects.toThrow('No core project');
  });

  it('a seq already announced but not yet read starts a read', async () => {
    h.open(3);
    h.store.handleEvent('intentApplied', intentApplied(4, []));
    const req = h.requests.shift();
    req?.answer({ ok: false, errorCode: 'RPC_TIMEOUT', error: 'x' });
    await flush();
    for (const t of h.live()) t.cancelled = true; // drop the retry timer: the waiter must start its own read
    const w = h.store.whenAtLeast(4);
    expect(h.requests.map((r) => r.method)).toEqual(['project.snapshot']);
    await h.reply('project.snapshot', snapshot({ seq: 4 }));
    await expect(w).resolves.toMatchObject({ seq: 4 });
  });
});

describe('CoreDocumentStore: the clip cache (S8)', () => {
  /** Answer every clips request as it comes, each id with `notes` notes. */
  async function serveClips(read: Promise<unknown>, notes: number = 0): Promise<void> {
    for (;;) {
      await flush();
      const req = h.requests.find((r) => r.method === 'project.clips');
      if (!req) break;
      h.requests.splice(h.requests.indexOf(req), 1);
      const asked = (req.params as { clipIds: string[] }).clipIds;
      req.answer({ ok: true, data: clipsReply(asked.map((id) => ({ id, notes: Array.from({ length: notes }, (_, i): [number, number, number, number] => [i, 1, 60, 100]) }))) });
    }
    await read;
  }

  it('fetches only what is missing, then serves from the cache', async () => {
    h.open(3);
    const first = h.store.getClips([IDS.clipBass]);
    await flush();
    expect(h.requests[0]?.params).toEqual({ clipIds: [IDS.clipBass] });
    await h.reply('project.clips', clipsReply([{ id: IDS.clipBass, notes: [[0, 48_000, 36, 100]] }]));
    expect(await first).toEqual({ ok: true, data: [{ id: IDS.clipBass, notes: [{ start: 0, dur: 48_000, pitch: 36, vel: 100 }] }] });
    const second = h.store.getClips([IDS.clipBass, IDS.clipLead]);
    await flush();
    expect(h.requests[0]?.params).toEqual({ clipIds: [IDS.clipLead] });
    await h.reply('project.clips', clipsReply([{ id: IDS.clipLead, notes: [] }]));
    expect((await second).ok).toBe(true);
  });

  it('fetches in chunks of CLIP_FETCH_CHUNK ids', async () => {
    h.open(3);
    const ids = Array.from({ length: 2 * CLIP_FETCH_CHUNK + 6 }, (_, i) => `c-${i}`);
    const read = h.store.getClips(ids);
    const sizes: number[] = [];
    while (sizes.reduce((a, b) => a + b, 0) < ids.length) {
      await flush();
      const req = h.requests.shift();
      const asked = (req?.params as { clipIds: string[] }).clipIds;
      sizes.push(asked.length);
      req?.answer({ ok: true, data: clipsReply(asked.map((id) => ({ id, notes: [] }))) });
    }
    expect(sizes).toEqual([CLIP_FETCH_CHUNK, CLIP_FETCH_CHUNK, 6]);
    expect((await read).ok).toBe(true);
  });

  it('M7: least recently used goes first; a hit refreshes recency', async () => {
    h.open(3);
    await serveClips(h.store.getClips(['a', 'b']));
    expect(h.store.peekClip('a')).toBeDefined(); // a is now the most recent
    await serveClips(h.store.getClips(Array.from({ length: MAX_CACHED_CLIPS - 1 }, (_, i) => `x-${i}`)));
    expect(h.store.peekClip('b')).toBeUndefined();
    expect(h.store.peekClip('a')).toBeDefined();
    expect(h.store.getClipCacheSize().clips).toBe(MAX_CACHED_CLIPS);
  });

  it('counts notes, and an eviction gives them back', async () => {
    h.open(3);
    await serveClips(h.store.getClips([IDS.clipBass, IDS.clipLead]), 3);
    expect(h.store.getClipCacheSize()).toEqual({ clips: 2, notes: 6 });
    await h.event('intentApplied', intentApplied(4, [SCOPE.clipNotes(IDS.clipBass)], 'agent:r', 'clip.editNotes'));
    expect(h.store.peekClip(IDS.clipBass)).toBeUndefined();
    expect(h.store.peekClip(IDS.clipLead)).toBeDefined();
    expect(h.store.getClipCacheSize()).toEqual({ clips: 1, notes: 3 });
    await h.reply('project.snapshot', snapshot({ seq: 4 }));
  });

  it('a fetch raced by an eviction is returned but not cached', async () => {
    h.open(3);
    const read = h.store.getClips([IDS.clipLead]);
    await flush();
    await h.event('intentApplied', intentApplied(4, [SCOPE.clipNotes(IDS.clipLead)]));
    await h.reply('project.clips', clipsReply([{ id: IDS.clipLead, notes: [[0, 1, 60, 1]] }]));
    expect((await read).ok).toBe(true);
    expect(h.store.peekClip(IDS.clipLead)).toBeUndefined();
    await h.reply('project.snapshot', snapshot({ seq: 4 }));
  });

  it('a malformed clips reply is REPLY_SHAPE; a failure passes through typed; nothing held is NO_PROJECT', async () => {
    expect(await h.store.getClips([IDS.clipBass])).toMatchObject({ ok: false, errorCode: 'NO_PROJECT' });
    h.open(3);
    const a = h.store.getClips([IDS.clipBass]);
    await flush();
    await h.reply('project.clips', { clips: [{ id: IDS.clipBass, notes: [{ start: -1, dur: 1, pitch: 1, vel: 1 }] }] });
    expect(await a).toMatchObject({ ok: false, errorCode: 'REPLY_SHAPE' });
    const b = h.store.getClips([IDS.clipBass]);
    await flush();
    await h.play([{ dir: 'reply', method: 'project.clips', error: { errorCode: 'NOT_FOUND', error: 'clip' } }]);
    expect(await b).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  });
});
