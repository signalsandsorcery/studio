/**
 * @jest-environment node
 *
 * S-496 (L5 S6, doc 12 §2.3 C-8 rows; ADR 0006 D23-D25, D28, §8.1): the app-data tools and the renderer's scene
 * musical-context IPC on a core project, against the S6 fake core (services/__tests__/fixtures/core-s6-fake-core.ts).
 * Every tool runs through the real registry gate with a legacy handler that throws, and the legacy engine and the
 * music DB throw if reached: nothing here may touch them.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { peekCoreDocumentStore } from '../../../services/core-document-runtime';
import { CORE_ROUTED_TOOLS, CORE_ROUTED_READS } from '../../tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { coreAppDataOnClose, coreAppDataOnEvent, sideWriteTracker } from '../../../services/core-app-data';
import {
  coreRenameScene, coreSaveSceneChordProgression, coreSaveSceneExtractionAudit, coreSaveSceneGenre, coreSaveTempo, coreSetSceneBars,
  coreSetSceneTimeSignature,
} from '../../../services/core-scene-ipc';
import { currentCoreWrite, runInCoreWrite, runInPageUndoStep } from '../../../services/core-write-context';
import { isPageUndoStep, newPageUndoStep } from '../../../../shared/utils/page-undo-step';
import { CORE_APP_DATA_TOOL_HANDLERS } from '../core-app-data-handlers';
import { CORE_TOOL_HANDLERS } from '../core-tool-handlers';

let fake: FakeCoreS6;
const registry = ToolRegistry.getInstance();

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    registry.register({
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    } as ToolDefinition);
  }
}

const run = (name: string, params: Record<string, unknown> = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });
const doc = () => peekCoreDocumentStore()?.getDocument();
const scene = (id: string) => doc()?.project.decks[0]?.scenes.find((s) => s.id === id);
const submits = () => fake.calls.filter((c) => c.method === 'intent.submit').map((c) => c.params);

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 1));
  expect(cond()).toBe(true);
}

/** The Song fixture with Verse emptied (its contract is unlocked), so the context can be written. */
function emptyVerse(): FakeCoreS6 {
  const f = new FakeCoreS6();
  const decks = f.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>;
  (decks[0]!.scenes[0] as Record<string, unknown>).tracks = [];
  return f;
}

/** #585: the Song fixture's Verse (it keeps its tracks) with a genre and/or its chords cleared. */
function verseWith(opts: { genre?: string; noChords?: boolean }): FakeCoreS6 {
  const f = new FakeCoreS6();
  const verse = (f.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]!.scenes[0] as Record<string, any>;
  if (opts.genre !== undefined) verse.meta = { ...(verse.meta ?? {}), 'app.genre': opts.genre };
  if (opts.noChords) verse.chords = { ...verse.chords, segments: [] };
  return f;
}

beforeEach(() => {
  jest.spyOn(Math, 'random').mockReturnValue(0.99);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
});

afterEach(() => {
  coreAppDataOnClose();
  uninstallFakeCoreS6();
  registry.clear();
  jest.restoreAllMocks();
});

describe('the ledger', () => {
  it('routes the S6 tools to core handlers; the reads are marked read-only', () => {
    for (const t of Object.keys(CORE_APP_DATA_TOOL_HANDLERS)) {
      expect(CORE_ROUTED_TOOLS).toContain(t);
      expect(CORE_TOOL_HANDLERS[t]).toBe(CORE_APP_DATA_TOOL_HANDLERS[t]);
    }
    expect(CORE_ROUTED_READS.has('get_musical_context')).toBe(true);
    expect(CORE_ROUTED_READS.has('sas_project_notes_read')).toBe(true);
    expect(CORE_ROUTED_READS.has('set_musical_context')).toBe(false);
    expect(CORE_ROUTED_READS.has('sas_project_notes_write')).toBe(false);
  });
});

describe('get_musical_context on a core project', () => {
  it('reads the focus scene: the typed key and chords, the meta genre, the project tempo', async () => {
    fake = new FakeCoreS6();
    ((fake.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]!.scenes[0] as Record<string, unknown>).meta = { 'app.genre': 'lo-fi' };
    installFakeCoreS6(fake);
    const r = await run('get_musical_context');
    expect(r).toMatchObject({ success: true, changes: { key: 'C major', bpm: 120, timeSignature: '4/4', chordProgression: 'Cmaj - Fmaj - Gmaj', genre: 'lo-fi', sceneId: IDS.verse } });
    expect(submits()).toEqual([]);
  });
});

describe('set_musical_context on a core project', () => {
  it('writes key, chords, genre and tempo as ONE batch with baseSeq (one undo step); the store shows it', async () => {
    fake = installFakeCoreS6(emptyVerse());
    const r = await run('set_musical_context', { key: 'A minor', chords: 'Am - F - C - G', genre: 'lo-fi', bpm: 90 });
    expect(r.success).toBe(true);
    const sent = submits();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ command: 'intent.batch', baseSeq: 3 });
    const members = ((sent[0]!.params as Record<string, unknown>).intents as Array<{ command: string; params: Record<string, unknown> }>);
    expect(members.map((m) => m.command)).toEqual(['project.setTempo', 'scene.setKey', 'scene.setChords', 'meta.patch']);
    expect(members[1]!.params).toEqual({ sceneId: IDS.verse, key: { tonic: 'A', mode: 'minor' } });
    // One segment per bar (merged per-slot runs), ticks on the 4/4 grid; the lock and seed are kept.
    expect(members[2]!.params).toEqual({
      sceneId: IDS.verse,
      chords: {
        locked: true,
        seed: 7,
        segments: [
          { start: 0, end: 192_000, root: 'A', quality: 'm' },
          { start: 192_000, end: 384_000, root: 'F', quality: '' },
          { start: 384_000, end: 576_000, root: 'C', quality: '' },
          { start: 576_000, end: 768_000, root: 'G', quality: '' },
        ],
      },
    });
    expect(members[3]!.params).toEqual({ target: { kind: 'scene', id: IDS.verse }, set: { 'app.genre': 'lo-fi' }, remove: [] });
    expect(scene(IDS.verse)?.key).toEqual({ tonic: 'A', mode: 'minor' });
    expect(scene(IDS.verse)?.meta['app.genre']).toBe('lo-fi');
    expect(doc()?.project.tempo).toBe(90);
    expect(r.changes).toMatchObject({ key: 'A minor', chords: 'Am - F - C - G', genre: 'lo-fi', bpm: 90 });
    expect(typeof (r.changes as Record<string, unknown>).coreSeq).toBe('number');
  });

  it('a value the core already holds is not resent (no empty undo step)', async () => {
    fake = installFakeCoreS6(emptyVerse());
    const r = await run('set_musical_context', { key: 'C major', bpm: 120 });
    expect(r).toMatchObject({ success: true, changes: { unchanged: true } });
    expect(submits()).toEqual([]);
  });

  it('a key alone changes only the key (the chords stay as they are)', async () => {
    fake = installFakeCoreS6(emptyVerse());
    await run('set_musical_context', { key: 'D minor' });
    const sent = submits();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ command: 'scene.setKey', params: { sceneId: IDS.verse, key: { tonic: 'D', mode: 'minor' } } });
  });

  it('"Bb" survives the legacy parser as Bb (the core refuses "BB")', async () => {
    fake = installFakeCoreS6(emptyVerse());
    await run('set_musical_context', { key: 'Bb major', chords: 'Bb - Eb' });
    const members = ((submits()[0]!.params as Record<string, unknown>).intents as Array<{ command: string; params: Record<string, unknown> }>);
    expect(members[0]!.params).toEqual({ sceneId: IDS.verse, key: { tonic: 'Bb', mode: 'major' } });
    const segs = (members[1]!.params.chords as { segments: Array<{ root: string }> }).segments;
    expect(segs.map((s) => s.root)).toEqual(['Bb', 'Eb', 'Bb', 'Eb']);
  });

  it('the contract lock: a scene with tracks refuses key/chords/genre, and nothing is sent; bpm alone still goes', async () => {
    fake = installFakeCoreS6(verseWith({ genre: 'house' }));
    const r = await run('set_musical_context', { key: 'A minor', chords: 'Am - F' });
    expect(r).toMatchObject({ success: false, error: 'The key and chords are locked: the scene already has tracks' });
    expect(submits()).toEqual([]);
    const t = await run('set_musical_context', { bpm: 100 });
    expect(t.success).toBe(true);
    expect(submits()).toEqual([expect.objectContaining({ command: 'project.setTempo', params: { bpm: 100 } })]);
  });

  // #585: a scene that got tracks before a contract can have the MISSING parts filled in; what its tracks may follow
  // (an existing chord progression) stays, and nothing about bars or meter is written by this tool.
  it('#585: no contract yet (no genre, chords set): the genre alone is filled in; key/chords are refused, nothing sent', async () => {
    fake = installFakeCoreS6(verseWith({}));
    expect(scene(IDS.verse)?.tracks.length).toBeGreaterThan(0);
    const refused = await run('set_musical_context', { key: 'A minor', chords: 'Am - F', genre: 'house' });
    expect(refused).toMatchObject({ success: false, error: 'Scene chords locked: the scene already has tracks' });
    expect(submits()).toEqual([]);
    const r = await run('set_musical_context', { genre: 'house' });
    expect(r.success).toBe(true);
    await until(() => scene(IDS.verse)?.meta['app.genre'] === 'house');
    const sent = JSON.stringify(submits());
    expect(sent).not.toContain('setChords');
    expect(sent).not.toContain('setLength');
    expect(sent).not.toContain('setMeter');
  });

  it('#585: no contract yet and no chords: key, chords and genre are filled in with the tracks kept', async () => {
    fake = installFakeCoreS6(verseWith({ noChords: true }));
    const tracksBefore = scene(IDS.verse)!.tracks.map((t) => t.id);
    const r = await run('set_musical_context', { key: 'A minor', chords: 'Am - F - C - G', genre: 'house' });
    expect(r.success).toBe(true);
    await until(() => (scene(IDS.verse)?.chords.segments.length ?? 0) > 0);
    expect(scene(IDS.verse)!.tracks.map((t) => t.id)).toEqual(tracksBefore);
    expect(scene(IDS.verse)?.meta['app.genre']).toBe('house');
  });

  it('D23 caps: a batch refused for meta is resubmitted without the meta patch, and the dropped key is reported', async () => {
    fake = emptyVerse();
    fake.metaLimitBytes = 10;
    installFakeCoreS6(fake);
    const r = await run('set_musical_context', { key: 'A minor', chords: 'Am - F', genre: 'a genre with a long name' });
    expect(r.success).toBe(true);
    expect(r.changes).toMatchObject({ droppedMeta: ['app.genre'] });
    const sent = submits();
    expect(sent).toHaveLength(2);
    const second = ((sent[1]!.params as Record<string, unknown>).intents as Array<{ command: string }>).map((m) => m.command);
    expect(second).toEqual(['scene.setKey', 'scene.setChords']);
    expect(scene(IDS.verse)?.key).toEqual({ tonic: 'A', mode: 'minor' });
  });

  it('a concurrent edit (SEQ_CONFLICT) re-reads once and resends when what it depends on is unchanged', async () => {
    fake = installFakeCoreS6(emptyVerse());
    fake.onNextSubmit = (): void => {
      fake.seq++; // another actor's edit elsewhere in the document
    };
    const r = await run('set_musical_context', { bpm: 95 });
    expect(r.success).toBe(true);
    expect(submits()).toHaveLength(2);
    expect(doc()?.project.tempo).toBe(95);
  });

  it('the core tempo range is enforced before anything is sent', async () => {
    fake = installFakeCoreS6(emptyVerse());
    const r = await run('set_musical_context', { bpm: 400 });
    expect(r.success).toBe(false);
    expect(submits()).toEqual([]);
  });
});

describe('the project journal (a side file: answered at acceptance, durable at sideFileChanged)', () => {
  beforeEach(() => {
    fake = installFakeCoreS6(new FakeCoreS6());
    fake.forwardEventsTo(coreAppDataOnEvent);
  });

  it('reads an empty journal, then a written one', async () => {
    expect(await run('sas_project_notes_read')).toMatchObject({ success: true, changes: { body: '', exists: false, sha: null } });
    fake.externalJournalWrite('# Decisions');
    expect(await run('sas_project_notes_read')).toMatchObject({ success: true, changes: { body: '# Decisions', exists: true } });
  });

  it('append: journal.get, then journal.put with ifSha of the read; durable once the commit says so', async () => {
    fake.externalJournalWrite('one');
    const pending = run('sas_project_notes_write', { body: 'two' });
    await until(() => sideWriteTracker().size() > 0);
    fake.commit();
    const r = await pending;
    expect(r).toMatchObject({ success: true, changes: { mode: 'append', durability: 'committed', totalBytes: 7 } });
    const put = fake.calls.find((c) => c.method === 'journal.put');
    expect(put?.params).toMatchObject({ body: 'one\ntwo', actor: 'app' });
    expect(typeof put?.params.ifSha).toBe('string');
    expect(sideWriteTracker().size()).toBe(0);
  });

  it('SIDE_CONFLICT (another writer between the read and the put) re-reads once and appends to the new body', async () => {
    fake.externalJournalWrite('one');
    fake.beforeJournalPut = (): void => fake.externalJournalWrite('one\nother');
    const pending = run('sas_project_notes_write', { body: 'two' });
    await until(() => sideWriteTracker().size() > 0);
    fake.commit();
    const r = await pending;
    expect(r.success).toBe(true);
    const puts = fake.calls.filter((c) => c.method === 'journal.put').map((c) => c.params.body);
    expect(puts).toEqual(['one\ntwo', 'one\nother\ntwo']);
  });

  it('a failed commit is reported: the write is not durable', async () => {
    const pending = run('sas_project_notes_write', { body: 'x', mode: 'replace' });
    await until(() => sideWriteTracker().size() > 0);
    fake.commit({ fail: true });
    const r = await pending;
    expect(r).toMatchObject({ success: false, error: 'write_failed', changes: { durability: 'failed' } });
  });

  it('a close before the commit is reported as abandoned', async () => {
    const pending = run('sas_project_notes_write', { body: 'x' });
    await until(() => sideWriteTracker().size() > 0);
    coreAppDataOnClose();
    expect(await pending).toMatchObject({ success: false, error: 'project_closed', changes: { durability: 'abandoned' } });
  });

  it('a read-only document refuses the write up front (nothing sent)', async () => {
    uninstallFakeCoreS6();
    fake = installFakeCoreS6(new FakeCoreS6(), { readOnly: true, readOnlyWhy: 'upgradeCommitFailed', mode: 'readOnly' });
    const r = await run('sas_project_notes_write', { body: 'x' });
    expect(r.success).toBe(false);
    expect(fake.calls.filter((c) => c.method === 'journal.put')).toEqual([]);
  });

  it('the legacy 1 MB cap is kept', async () => {
    const r = await run('sas_project_notes_write', { body: 'x'.repeat(1_000_001), mode: 'replace' });
    expect(r).toMatchObject({ success: false, error: 'body_too_large' });
    expect(fake.calls.filter((c) => c.method === 'journal.put')).toEqual([]);
  });
});

describe('the scene musical-context IPC on a core project (core-scene-ipc.ts)', () => {
  it('save-scene-chord-progression: the legacy grid becomes typed chords and key, one batch; duplicates are reported', async () => {
    fake = installFakeCoreS6(new FakeCoreS6());
    const r = await coreSaveSceneChordProgression({
      sceneId: IDS.chorus,
      chordProgression: {
        key: { tonic: 'E', mode: 'minor' },
        chords: [
          { root: 'E', quality: 'm', position: 0 },
          { root: 'E', quality: 'm', position: 1 },
          { root: 'E', quality: 'm', position: 1 },
          { root: 'C', quality: '', position: 3 },
        ],
        barsPerChord: 1,
      },
    });
    expect(r).toMatchObject({ success: true, sceneId: IDS.chorus });
    expect(r.dropped).toHaveLength(1);
    // Chorus is 3/4: a slot is 48,000 ticks; the gap at slot 2 stays a gap.
    expect(scene(IDS.chorus)?.chords.segments).toEqual([
      { start: 0, end: 96_000, root: 'E', quality: 'm' },
      { start: 144_000, end: 192_000, root: 'C', quality: '' },
    ]);
    expect(scene(IDS.chorus)?.key).toEqual({ tonic: 'E', mode: 'minor' });
  });

  it('save-scene-chord-progression with a genre (#683 row 76): key, chords and genre are ONE batch, one undo step', async () => {
    fake = installFakeCoreS6(emptyVerse());
    const chordProgression = { key: { tonic: 'D', mode: 'minor' }, chords: [{ root: 'D', quality: 'm', position: 0 }], barsPerChord: 1 };
    const r = await coreSaveSceneChordProgression({ sceneId: IDS.verse, chordProgression, genre: 'techno' });
    expect(r).toMatchObject({ success: true, sceneId: IDS.verse });
    const sent = submits();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ command: 'intent.batch' });
    const members = ((sent[0]!.params as Record<string, unknown>).intents as Array<{ command: string; params: Record<string, unknown> }>);
    expect(members.map((m) => m.command)).toEqual(['scene.setKey', 'scene.setChords', 'meta.patch']);
    expect(members[2]!.params).toEqual({ target: { kind: 'scene', id: IDS.verse }, set: { 'app.genre': 'techno' }, remove: [] });
    expect(scene(IDS.verse)?.key).toEqual({ tonic: 'D', mode: 'minor' });
    expect(scene(IDS.verse)?.meta['app.genre']).toBe('techno');
    // The same contract again: nothing to send, and it says so (the caller then has nothing to undo).
    expect(await coreSaveSceneChordProgression({ sceneId: IDS.verse, chordProgression, genre: 'techno' })).toMatchObject({ success: true, unchanged: true });
    expect(submits()).toHaveLength(1);
    // Without a genre the scene's genre is left alone.
    await coreSaveSceneChordProgression({ sceneId: IDS.verse, chordProgression: { ...chordProgression, key: { tonic: 'E', mode: 'minor' } } });
    expect(scene(IDS.verse)?.meta['app.genre']).toBe('techno');
  });

  // #683 row 85 (D-1013: one action by the musician, one Undo). The Core joins writes that carry one `plan:` group
  // into one undo step (ADR 0006 D26; proved in the Core's contract_one_undo test), so the page's token must reach
  // EVERY write of the action: a write without it is a second step.
  describe('a page action\u2019s undo step (#683 row 85)', () => {
    /** Every write the fake Core received, as { what, group }. */
    const writes = () => fake.calls
      .filter((c) => c.method === 'intent.submit' || c.method === 'entity.putData' || c.method === 'entity.setData')
      .map((c) => ({ what: c.method === 'intent.submit' ? String((c.params as { command?: unknown }).command) : c.method, group: (c.params as { group?: unknown }).group }));

    it('every save of one contract description carries the page\u2019s token as its group: length, meter, tempo, key with chords and genre, genre alone, name, audit (the prompt: core-composition.s639)', async () => {
      fake = installFakeCoreS6(emptyVerse());
      const step = newPageUndoStep();
      expect(isPageUndoStep(step)).toBe(true);
      const chordProgression = { key: { tonic: 'D', mode: 'minor' }, chords: [{ root: 'D', quality: 'm', position: 0 }], barsPerChord: 1 };
      const saves: Array<[string, () => Promise<{ success: boolean }>]> = [
        ['length', () => coreSetSceneBars(IDS.verse, 8)],
        ['meter', () => coreSetSceneTimeSignature(IDS.verse, '3/4')],
        // The Song fixture has several scenes, so its tempo is locked: the lock is read from no document here.
        ['tempo', () => coreSaveTempo(97, undefined, null)],
        ['key, chords and genre', () => coreSaveSceneChordProgression({ sceneId: IDS.verse, chordProgression, genre: 'techno' })],
        ['genre alone', () => coreSaveSceneGenre(IDS.verse, 'house')],
        ['name', () => coreRenameScene(IDS.verse, 'dark slo')],
        ['audit', () => coreSaveSceneExtractionAudit(IDS.verse, { key: 'D minor', progression: null, bpm: '97', genre: 'techno' })],
      ];
      for (const [name, save] of saves) {
        const before = writes().length;
        expect({ name, reply: await runInPageUndoStep(step, save) }).toMatchObject({ name, reply: { success: true } });
        const sent = writes().slice(before);
        // It wrote, and every write of it carries the token.
        expect({ name, wrote: sent.length > 0, groups: sent.map((w) => w.group) }).toEqual({ name, wrote: true, groups: sent.map(() => step) });
      }
    });

    it('a save without a token is its own step, as before: no group', async () => {
      fake = installFakeCoreS6(emptyVerse());
      expect(await runInPageUndoStep(undefined, () => coreSaveSceneGenre(IDS.verse, 'house'))).toMatchObject({ success: true });
      expect(await coreSaveSceneGenre(IDS.verse, 'techno')).toMatchObject({ success: true });
      expect(writes().map((w) => w.group)).toEqual([undefined, undefined]);
    });

    it('a token a page may not name is refused before anything is written: an agent run\u2019s, a tool call\u2019s, a plain one', async () => {
      fake = installFakeCoreS6(emptyVerse());
      for (const bad of ['plan:run-7', 'plan:call-int_1', 'gesture-1', 'plan:page-', `plan:page-${'x'.repeat(55)}`, 'plan:page-a b', 7, {}]) {
        expect(isPageUndoStep(bad)).toBe(false);
        expect(() => runInPageUndoStep(bad, () => coreSaveSceneGenre(IDS.verse, 'house'))).toThrow('not one a page may name');
      }
      expect(writes()).toEqual([]);
    });

    it('inside a call that has its own write context (a tool, a gateway command) that call\u2019s group stays', async () => {
      fake = installFakeCoreS6(emptyVerse());
      const outer = { actor: 'agent:x', group: 'plan:call-int_9', seqs: [] };
      await runInCoreWrite(outer, () => runInPageUndoStep(newPageUndoStep(), async () => {
        expect(currentCoreWrite()).toBe(outer);
        return coreSaveSceneGenre(IDS.verse, 'house');
      }));
      expect(writes().map((w) => w.group)).toEqual(['plan:call-int_9']);
    });
  });

  it('save-scene-genre: a meta patch; an empty genre removes the key; the same value sends nothing', async () => {
    fake = installFakeCoreS6(new FakeCoreS6());
    expect(await coreSaveSceneGenre(IDS.verse, 'house')).toMatchObject({ success: true });
    expect(scene(IDS.verse)?.meta['app.genre']).toBe('house');
    expect(await coreSaveSceneGenre(IDS.verse, 'house')).toMatchObject({ success: true, unchanged: true });
    expect(await coreSaveSceneGenre(IDS.verse, '')).toMatchObject({ success: true });
    expect(scene(IDS.verse)?.meta['app.genre']).toBeUndefined();
    expect(submits().map((s) => s.command)).toEqual(['meta.patch', 'meta.patch']);
  });

  it('a non-integer position is refused (nothing sent)', async () => {
    fake = installFakeCoreS6(new FakeCoreS6());
    const r = await coreSaveSceneChordProgression({ sceneId: IDS.verse, chordProgression: { key: { tonic: 'C', mode: 'major' }, chords: [{ root: 'C', quality: '', position: 0.5 }] } });
    expect(r).toMatchObject({ success: false, errorCode: 'INVALID_PARAMS' });
    expect(submits()).toEqual([]);
  });
});

describe('#615: the context of a NAMED scene (the focus does not follow scene_create)', () => {
  /** The Song fixture with Chorus emptied (its contract is open); Verse stays the focus scene. */
  function emptyChorus(): FakeCoreS6 {
    const f = new FakeCoreS6();
    const chorus = (f.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]!.scenes.find((x) => x.id === IDS.chorus)!;
    chorus.tracks = [];
    return f;
  }

  it('set_musical_context scene="Chorus" writes the Chorus, not the focus scene, and the reply names it', async () => {
    fake = installFakeCoreS6(emptyChorus());
    const r = await run('set_musical_context', { scene: 'Chorus', key: 'D minor', chords: 'Dm - Bb - F - C', genre: 'house' });
    expect(r).toMatchObject({ success: true, changes: { sceneId: IDS.chorus, sceneName: 'Chorus', genre: 'house' } });
    expect(r.message).toMatch(/^Scene 'Chorus': /);
    const members = ((submits()[0]!.params as Record<string, unknown>).intents as Array<{ command: string; params: Record<string, unknown> }>);
    expect(members.every((m) => (m.params.sceneId ?? m.params.target ?? IDS.chorus) !== IDS.verse)).toBe(true);
    expect(members.find((m) => m.command === 'scene.setKey')!.params).toEqual({ sceneId: IDS.chorus, key: { tonic: 'D', mode: 'minor' } });
    await until(() => scene(IDS.chorus)?.key?.tonic === 'D');
    expect(scene(IDS.verse)?.key).toEqual({ tonic: 'C', mode: 'major' }); // the focus scene is untouched
  });

  it('by id as well (sceneId is the same parameter); with no scene the reply names the focus scene it wrote', async () => {
    fake = installFakeCoreS6(emptyChorus());
    expect(await run('set_musical_context', { sceneId: IDS.chorus, genre: 'techno' })).toMatchObject({ success: true, changes: { sceneId: IDS.chorus, sceneName: 'Chorus' } });
    const focus = await run('set_musical_context', { bpm: 100 });
    expect(focus).toMatchObject({ success: true, changes: { sceneName: 'Verse' } });
  });

  it('an unknown scene is refused through the selector, and nothing is sent', async () => {
    fake = installFakeCoreS6(emptyChorus());
    const r = await run('set_musical_context', { scene: 'No Such Scene', genre: 'house' });
    expect(r.success).toBe(false);
    expect(submits()).toEqual([]);
  });

  it('get_musical_context reads a named scene', async () => {
    fake = installFakeCoreS6(new FakeCoreS6());
    const r = await run('get_musical_context', { scene: IDS.chorus });
    expect(r).toMatchObject({ success: true, changes: { sceneId: IDS.chorus, sceneName: 'Chorus', key: 'A minor' } });
  });
});
