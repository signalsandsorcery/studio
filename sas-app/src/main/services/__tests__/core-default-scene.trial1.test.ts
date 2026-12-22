/**
 * @jest-environment node
 *
 * Trial 1 (2026-11-12, Steve: "I would have expected to see a default scene?"): a "New project (new engine)" gets the
 * legacy New's default scene: one 4-bar scene, the legacy randomized progression in a random key, inserted on loop-a
 * at index 0 as ONE intent, then activated through the core's session (`scene.activate`). A project that already
 * holds a scene, or a read-only one, is left alone; nothing here ever throws.
 */
import { describe, expect, it } from '@jest/globals';
import { parseCoreSnapshot, type CoreDocument } from '../core-document';
import type { CoreIntent, CoreWriteResult } from '../core-intents';
import {
  DEFAULT_CORE_SCENE_BARS,
  DEFAULT_CORE_SCENE_NAME,
  defaultSceneInsert,
  defaultSceneProgression,
  newProjectScene,
  seedCoreDefaultScene,
  type SeedDefaultSceneDeps,
} from '../core-default-scene';
import { WHOLE_TICKS } from '../core-document';

const SCENE_ID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const EPOCH = '0123456789abcdef';

function rawDoc(opts: { scenes?: unknown[]; meter?: { num: number; den: number }; readOnly?: string | null; mode?: string; seq?: number } = {}): Record<string, unknown> {
  return {
    seq: opts.seq ?? 0,
    committed: { generation: 1, lastSeq: 0 },
    mode: opts.mode ?? 'readWrite',
    readOnly: opts.readOnly ?? null,
    undo: { depth: 0, redoDepth: 0 },
    session: {},
    stale: {},
    openEpoch: EPOCH,
    project: {
      id: '11111111-2222-4333-8444-555555555555',
      name: 'Untitled',
      tempo: 120,
      meter: opts.meter ?? { num: 4, den: 4 },
      decks: [
        { id: 'loop-a', vcaDb: 0, scenes: opts.scenes ?? [] },
        { id: 'loop-b', vcaDb: 0, scenes: [] },
      ],
      meta: {},
    },
  };
}

function doc(raw: Record<string, unknown> = rawDoc()): CoreDocument {
  const r = parseCoreSnapshot(raw, 0);
  if (!r.ok) throw new Error(`${r.path}: ${r.why}`);
  return r.value;
}

/** A fixed sequence for Math.random: tonic index, mode index, seed fraction. */
function seq(...xs: number[]): () => number {
  let i = 0;
  return () => xs[i++ % xs.length] as number;
}

interface Recorded {
  submits: Array<{ intents: readonly CoreIntent[]; opts: { baseSeq?: number; baseEpoch?: string | null } }>;
  activated: string[];
  resyncs: number;
  warns: string[];
}

function deps(
  d: CoreDocument | null,
  over: Partial<SeedDefaultSceneDeps> = {}
): { deps: SeedDefaultSceneDeps; rec: Recorded } {
  const rec: Recorded = { submits: [], activated: [], resyncs: 0, warns: [] };
  const base: SeedDefaultSceneDeps = {
    document: () => d,
    submit: async (intents, opts): Promise<CoreWriteResult<unknown>> => {
      rec.submits.push({ intents, opts });
      return { ok: true, data: { seq: 1, changed: true, caughtUp: true, result: {} } };
    },
    activate: async (sceneId) => {
      rec.activated.push(sceneId);
      return { ok: true };
    },
    resync: async () => {
      rec.resyncs++;
    },
    newId: () => SCENE_ID,
    random: seq(0.0, 0.0, 0.5), // C, major, seed 50000
    log: () => undefined,
    warn: (m) => rec.warns.push(m),
  };
  return { deps: { ...base, ...over }, rec };
}

describe('defaultSceneProgression: the legacy New algorithm', () => {
  it('major: I-IV-V-I, four beat slots per chord, 16 entries, seed below 100000', () => {
    const p = defaultSceneProgression(seq(0.0, 0.0, 0.12345)); // C major
    expect(p.key).toEqual({ tonic: 'C', mode: 'major' });
    expect(p.chords).toHaveLength(16);
    expect(p.chords.slice(0, 4).every((c) => c.root === 'C' && c.quality === 'maj')).toBe(true);
    expect(p.chords.map((c) => c.root).filter((_, i) => i % 4 === 0)).toEqual(['C', 'F', 'G', 'C']);
    expect(p.chords.map((c) => c.position)).toEqual([...Array(16).keys()]);
    expect(p.seed).toBe(12345);
    expect(p).toMatchObject({ barsPerChord: 1, locked: false });
  });

  it('minor: i-iv-v-i in min quality, wrapping round the octave', () => {
    const p = defaultSceneProgression(seq(11 / 12 + 0.01, 0.9, 0)); // B minor
    expect(p.key).toEqual({ tonic: 'B', mode: 'minor' });
    expect(p.chords.filter((_, i) => i % 4 === 0).map((c) => `${c.root}:${c.quality}`)).toEqual(['B:min', 'E:min', 'F#:min', 'B:min']);
  });

  it('a random() of exactly 1 never indexes past the lists', () => {
    const p = defaultSceneProgression(() => 1);
    expect(p.key).toEqual({ tonic: 'B', mode: 'minor' });
  });
});

describe('defaultSceneInsert', () => {
  it('one scene.insert on loop-a at 0: Scene 1, 4 bars, the project meter, key and merged chord segments', () => {
    const ins = defaultSceneInsert(SCENE_ID, { num: 4, den: 4 }, defaultSceneProgression(seq(0, 0, 0)));
    expect(ins.dropped).toEqual([]);
    expect(ins.intent.command).toBe('scene.insert');
    const p = ins.intent.params as { deckId: string; index: number; clips: unknown[]; scene: Record<string, unknown> };
    expect(p).toMatchObject({ deckId: 'loop-a', index: 0, clips: [] });
    expect(p.scene).toMatchObject({
      id: SCENE_ID,
      name: DEFAULT_CORE_SCENE_NAME,
      lengthBars: DEFAULT_CORE_SCENE_BARS,
      meter: { num: 4, den: 4 },
      levelDb: 0,
      muted: false,
      buses: [],
      tracks: [],
      key: { tonic: 'C', mode: 'major' },
    });
    const bar = WHOLE_TICKS; // one 4/4 bar = four quarter slots
    expect((p.scene.chords as { segments: unknown[] }).segments).toEqual([
      { start: 0, end: bar, root: 'C', quality: 'maj' },
      { start: bar, end: 2 * bar, root: 'F', quality: 'maj' },
      { start: 2 * bar, end: 3 * bar, root: 'G', quality: 'maj' },
      { start: 3 * bar, end: 4 * bar, root: 'C', quality: 'maj' },
    ]);
    expect(p.scene.chords).toMatchObject({ locked: false, seed: 0 });
  });

  it('the inserted scene reads back through the app parser exactly as sent (the snapshot shape)', () => {
    const ins = defaultSceneInsert(SCENE_ID, { num: 4, den: 4 }, defaultSceneProgression(seq(0.3, 0.7, 0.2)));
    const scene = (ins.intent.params as { scene: Record<string, unknown> }).scene;
    const d = doc(rawDoc({ scenes: [{ ...scene, meta: {} }] }));
    const s = d.project.decks[0]?.scenes[0];
    expect(s).toMatchObject({ id: SCENE_ID, name: 'Scene 1', lengthBars: 4, key: scene.key });
    expect(s?.chords.segments).toEqual((scene.chords as { segments: unknown[] }).segments);
  });

  it('a 3/4 project: the slots past 12 are left out and said so, the scene is still made', () => {
    const ins = defaultSceneInsert(SCENE_ID, { num: 3, den: 4 }, defaultSceneProgression(seq(0, 0, 0)));
    expect(ins.dropped).toHaveLength(4);
    const scene = (ins.intent.params as { scene: Record<string, unknown> }).scene;
    expect(scene.meter).toEqual({ num: 3, den: 4 });
    expect((scene.chords as { segments: Array<{ end: number }> }).segments.at(-1)?.end).toBe(12 * (WHOLE_TICKS / 4));
  });

  it('a progression the core would refuse: the scene without chords or key', () => {
    const ins = defaultSceneInsert(SCENE_ID, { num: 4, den: 4 }, { key: { tonic: 'H', mode: 'major' }, chords: [] });
    const scene = (ins.intent.params as { scene: Record<string, unknown> }).scene;
    expect(scene).not.toHaveProperty('chords');
    expect(scene).not.toHaveProperty('key');
    expect(ins.dropped[0]).toMatch(/the progression/);
  });
});

describe('seedCoreDefaultScene', () => {
  it('a fresh project: one insert with the document seq and epoch, then scene.activate, then a re-read', async () => {
    const { deps: dd, rec } = deps(doc(rawDoc({ seq: 7 })));
    expect(await seedCoreDefaultScene(dd)).toEqual({ seeded: true, sceneId: SCENE_ID, activated: true });
    expect(rec.submits).toHaveLength(1);
    expect(rec.submits[0]?.intents).toHaveLength(1);
    expect(rec.submits[0]?.intents[0]?.command).toBe('scene.insert');
    expect(rec.submits[0]?.opts).toEqual({ baseSeq: 7, baseEpoch: EPOCH });
    expect(rec.activated).toEqual([SCENE_ID]);
    expect(rec.resyncs).toBe(1);
  });

  it('a project that already holds a scene gets no second one', async () => {
    const existing = { id: SCENE_ID, name: 'Verse', lengthBars: 8, meter: { num: 4, den: 4 }, levelDb: 0, muted: false, buses: [], tracks: [], meta: {} };
    const { deps: dd, rec } = deps(doc(rawDoc({ scenes: [existing] })));
    expect(await seedCoreDefaultScene(dd)).toEqual({ seeded: false, reason: 'the project already holds a scene' });
    expect(rec.submits).toHaveLength(0);
    expect(rec.activated).toHaveLength(0);
  });

  it('no document, or a read-only one: nothing is sent', async () => {
    const none = deps(null);
    expect((await seedCoreDefaultScene(none.deps)).seeded).toBe(false);
    const ro = deps(doc(rawDoc({ readOnly: 'newer format', mode: 'readOnly' })));
    expect(await seedCoreDefaultScene(ro.deps)).toEqual({ seeded: false, reason: 'the project is read-only' });
    expect(none.rec.submits.length + ro.rec.submits.length).toBe(0);
  });

  it('a refused insert is reported and never activates a scene the core does not hold', async () => {
    const { deps: dd, rec } = deps(doc(), {
      submit: async () => ({ ok: false, errorCode: 'SEQ_CONFLICT', error: 'stale', retryable: false }),
    });
    expect(await seedCoreDefaultScene(dd)).toEqual({ seeded: false, reason: 'SEQ_CONFLICT: stale' });
    expect(rec.activated).toHaveLength(0);
    expect(rec.warns.join('\n')).toMatch(/SEQ_CONFLICT/);
  });

  it('activate refused or throwing: the scene stands (seeded), activated false, a warning', async () => {
    const refused = deps(doc(), { activate: async () => ({ ok: false, error: 'nope' }) });
    expect(await seedCoreDefaultScene(refused.deps)).toEqual({ seeded: true, sceneId: SCENE_ID, activated: false });
    const threw = deps(doc(), {
      activate: async () => {
        throw new Error('socket closed');
      },
    });
    expect(await seedCoreDefaultScene(threw.deps)).toEqual({ seeded: true, sceneId: SCENE_ID, activated: false });
    expect(threw.rec.warns.join('\n')).toMatch(/socket closed/);
  });

  it('S-561 NIT: the document is re-read before scene.activate; a project replaced meanwhile is never activated on', async () => {
    const first = doc(rawDoc({ seq: 3 }));
    const other = doc({ ...rawDoc(), project: { ...(rawDoc().project as Record<string, unknown>), id: '99999999-2222-4333-8444-555555555555' } });
    const reopened = doc({ ...rawDoc(), openEpoch: 'fedcba9876543210' });
    for (const [label, after] of [['none held', null], ['another project', other], ['another open of it', reopened]] as const) {
      let reads = 0;
      const { deps: dd, rec } = deps(first, { document: () => (reads++ === 0 ? first : after) });
      expect(await seedCoreDefaultScene(dd)).toEqual({ seeded: true, sceneId: SCENE_ID, activated: false });
      expect(rec.submits).toHaveLength(1);
      expect([label, rec.activated]).toEqual([label, []]);
      expect(rec.resyncs).toBe(0);
      expect(rec.warns.join('\n')).toMatch(/project changed before scene\.activate/);
    }
  });

  it('S-561 NIT: the same open, re-read with the scene in it (a newer seq), still activates', async () => {
    const first = doc(rawDoc({ seq: 3 }));
    const after = doc(rawDoc({ seq: 4 }));
    let reads = 0;
    const { deps: dd, rec } = deps(first, { document: () => (reads++ === 0 ? first : after) });
    expect(await seedCoreDefaultScene(dd)).toEqual({ seeded: true, sceneId: SCENE_ID, activated: true });
    expect(rec.activated).toEqual([SCENE_ID]);
    expect(reads).toBe(2);
  });

  it('never throws: a throwing submit is a result', async () => {
    const { deps: dd } = deps(doc(), {
      submit: async () => {
        throw new Error('lane broken');
      },
    });
    expect(await seedCoreDefaultScene(dd)).toEqual({ seeded: false, reason: 'lane broken' });
  });
});

it('#683: project.new gets the same scene the seed inserts, with its chords', () => {
  const random = (): number => 0.5;
  const inserted = defaultSceneInsert(SCENE_ID, { num: 4, den: 4 }, defaultSceneProgression(random)).intent.params.scene;
  expect(newProjectScene(SCENE_ID, random)).toEqual(inserted);
  expect(newProjectScene(SCENE_ID, random)).toMatchObject({ id: SCENE_ID, name: 'Scene 1', tracks: [], buses: [], chords: { segments: expect.any(Array) } });
});
