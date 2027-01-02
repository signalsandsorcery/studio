/**
 * @jest-environment node
 *
 * S-573 (Steve, D-475: "EVERY UI feature should be able to be controlled via an API"):
 *   - scene_generate_contract is the contract prompt's submit on a core project: contract-prompt:generate's generation
 *     with the scene's OWN meter and the sibling scenes read from the document, then the renderer's apply
 *     (LoopWorkstation.handleContractPromptSubmit: bars, meter, the BPM lock, tempo, key + chords, genre, the
 *     extraction audit) as ONE intent batch; a scene with tracks is "Contract Locked"; a failed generation writes
 *     nothing;
 *   - project_create_new_engine is "New project (new engine)": refused with the switch off, else newCoreProject
 *     under the one-transition guard. D-451: create_project is unchanged.
 * The music DB and the legacy engine are never touched.
 */
import type { AiRefusal } from '../../../../shared/types/ai-refusal.types';
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

jest.mock('../../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []), projectNameExists: jest.fn(() => false) },
}));
type Gen = (prompt: string, bars: number, siblings: unknown, opts: unknown) => Promise<Record<string, unknown>>;
const mockGenerate = jest.fn<Gen>();
jest.mock('../../../../music-engine/services/contract-prompt-service', () => ({
  generateContractFromPrompt: (prompt: string, bars: number, siblings: unknown, opts: unknown) => mockGenerate(prompt, bars, siblings, opts),
}));
const mockNewCore = jest.fn<(o: { name?: string }) => Promise<Record<string, unknown>>>();
jest.mock('../../../services/core-project-session', () => ({
  newCoreProject: (o: { name?: string }) => mockNewCore(o),
  prepareLegacyOpen: jest.fn(async () => ({ ok: true })),
}));
/** The description's store (its own suite: core-composition.s639.test.ts, on a Core that holds entity data). */
type Store = (sceneId: string, prompt: string | null) => Promise<{ success: boolean; durable: false; error?: string }>;
const mockStorePrompt = jest.fn<Store>();
jest.mock('../../../services/core-scene-contract-service', () => ({
  ...jest.requireActual<typeof import('../../../services/core-scene-contract-service')>('../../../services/core-scene-contract-service'),
  writeCoreSceneContract: (sceneId: string, prompt: string | null) => mockStorePrompt(sceneId, prompt),
}));
/** The job runs inline; the reply is the job reply (`changes.jobId`) with its outcome alongside, for the test to read. */
const mockEmitted: Array<{ type: string }> = [];
jest.mock('../../../services/async-job-helper', () => ({
  startAsyncJob: async (_opts: unknown, workflow: (p: (n: number, m?: string) => void, d: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: string }>) => {
    const outcome = await workflow(() => undefined, {});
    return { success: true, action: 'job', message: 'started', changes: { jobId: 'job-s573', status: 'running', outcome } };
  },
}));

import { ToolRegistry } from '../../../services/tool-registry';
import { IntentLog } from '../../../services/intent-log';
import { peekCoreDocumentStore } from '../../../services/core-document-runtime';
import { submitCoreIntents } from '../../../services/core-write-context';
import { CORE_ROUTED_TOOLS } from '../../tool-core-classification';
import type { OperationResult, ToolDefinition } from '../../../../shared/types/tool-registry.types';
import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from '../../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../../services/__tests__/fixtures/core-s3-transcripts';
import { create_project, project_create_new_engine } from '../../project-tools';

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
const scene = (id: string) => doc()?.project.decks.flatMap((d) => d.scenes).find((s) => s.id === id);
const submits = () => fake.calls.filter((c) => c.method === 'intent.submit').map((c) => c.params);

/** The Song fixture with Verse emptied (its contract is unlocked); `only`: Verse is the project's one scene. */
function emptyVerse(only = false): FakeCoreS6 {
  const f = new FakeCoreS6();
  const decks = f.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>;
  const verse = decks[0]!.scenes.find((s) => s.id === IDS.verse)!;
  verse.tracks = [];
  verse.buses = [];
  if (only) for (const d of decks) d.scenes = d.scenes.filter((s) => s.id === IDS.verse);
  return f;
}

function contract(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    success: true,
    parameters: {
      bpm: 118,
      key: { tonic: 'E', mode: 'minor' },
      style: 'pop',
      genre: 'Funky Breaks',
      extracted: { key: 'E minor', progression: 'im9 ivm9', bpm: '118', genre: 'Funky Breaks' },
    },
    chords: Array.from({ length: 24 }, (_, i) => (i < 12 ? 'E:m9' : 'A:m9')),
    effectiveBars: 8,
    effectiveTimeSignature: '3/4',
    ...over,
  };
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  mockGenerate.mockReset();
  mockNewCore.mockReset();
  mockStorePrompt.mockReset().mockResolvedValue({ success: true, durable: false });
});

afterEach(() => {
  uninstallFakeCoreS6();
  registry.clear();
  jest.restoreAllMocks();
});

describe('scene_generate_contract', () => {
  it('generates with the scene\'s own meter and the document\'s siblings, then applies it all as ONE batch', async () => {
    fake = installFakeCoreS6(emptyVerse());
    mockGenerate.mockResolvedValueOnce(contract());
    const before = submits().length;
    const tempo = doc()!.project.tempo;
    const r = await run('scene_generate_contract', { prompt: 'funky breaks, 8 bars in 3/4' });
    expect(r).toMatchObject({ success: true, changes: { sceneId: IDS.verse, key: 'E', mode: 'minor', bars: 8, timeSignature: '3/4', bpmLocked: true, bpm: tempo, suggestedBpm: 118, genre: 'Funky Breaks' } });
    const [prompt, bars, siblings, opts] = mockGenerate.mock.calls[0]!;
    expect([prompt, bars]).toEqual(['funky breaks, 8 bars in 3/4', 4]);
    expect(opts).toMatchObject({ timeSignature: '4/4', barsAuthority: 'prompt', meterAuthority: 'prompt' });
    // the chorus (A minor in the S6 fixture) is a sibling, read from the document (never the music DB)
    expect(siblings).toEqual([{ name: 'Chorus', key: 'A', mode: 'minor', genre: null }]);
    // ONE write: bars, meter, key, chords and the genre + audit in one batch (one undo step, all or nothing)
    const sent = submits().slice(before);
    expect(sent).toHaveLength(1);
    const batch = sent[0] as { command: string; params: { intents: Array<{ command: string }> } };
    expect(batch.command).toBe('intent.batch');
    expect(batch.params.intents.map((i) => i.command)).toEqual(['scene.setLength', 'scene.setMeter', 'scene.setKey', 'scene.setChords', 'meta.patch']);
    const v = scene(IDS.verse)!;
    expect(v.lengthBars).toBe(8);
    expect(v.meter).toEqual({ num: 3, den: 4 });
    expect(v.key).toEqual({ tonic: 'E', mode: 'minor' });
    expect(v.chords.segments.length).toBeGreaterThan(0);
    expect(v.meta['app.genre']).toBe('Funky Breaks');
    expect(v.meta['app.extracted']).toMatchObject({ key: 'E minor' });
    // the BPM lock (3 scenes): the tempo stays
    expect(doc()!.project.tempo).toBe(tempo);
    // and the description itself is stored on the scene, as the Contract box stores it
    expect(mockStorePrompt.mock.calls).toEqual([[IDS.verse, 'funky breaks, 8 bars in 3/4']]);
  });

  /** The engine names its open of the document in every reply. */
  const saysItsOpen = (): void => {
    const submit = fake.coreIntentSubmit.bind(fake);
    jest.spyOn(fake, 'coreIntentSubmit').mockImplementation(async (params) => {
      const r = await submit(params);
      return r.ok ? { ...r, data: { ...(r.data as object), openEpoch: fake.openEpoch } } : r;
    });
  };

  it('an engine that does not name its open: the batch is taken back all the same', async () => {
    fake = installFakeCoreS6(emptyVerse());
    mockGenerate.mockResolvedValueOnce(contract());
    mockStorePrompt.mockResolvedValueOnce({ success: false, durable: false, error: 'the store is full' });
    expect((await run('scene_generate_contract', { prompt: 'funky breaks, 8 bars in 3/4' })).message).toContain('Nothing was written.');
  });

  it('a description the store refuses takes the batch back: whole or not at all, as on the page', async () => {
    fake = installFakeCoreS6(emptyVerse());
    mockGenerate.mockResolvedValueOnce(contract());
    mockStorePrompt.mockResolvedValueOnce({ success: false, durable: false, error: 'the store is full' });
    const steps = () => fake.calls.filter((c) => c.method === 'intent.undo').length;
    const before = steps();
    saysItsOpen();
    const r = await run('scene_generate_contract', { prompt: 'funky breaks, 8 bars in 3/4' });
    expect(r).toMatchObject({ success: false, error: 'contract_prompt_not_stored' });
    expect(r.message).toContain('the store is full. Nothing was written.');
    expect({ undone: steps() - before }).toEqual({ undone: 1 });
    expect(await fake.coreIntentHistory({ limit: 1 })).toMatchObject({ data: { redoDepth: 0 } });
  });

  it('what someone else writes meanwhile stays when the batch cannot be taken back', async () => {
    fake = installFakeCoreS6(emptyVerse());
    mockGenerate.mockResolvedValueOnce(contract());
    mockStorePrompt.mockImplementationOnce(async () => {
      await fake.coreIntentSubmit({ command: 'mix.setMute', params: { strip: IDS.chorusPad, muted: true }, actor: 'app' });
      return { success: false, durable: false, error: 'the store is full' };
    });
    saysItsOpen();
    const muted = () => JSON.stringify(fake.project).includes('"muted":true');
    expect(muted()).toBe(false);
    const r = await run('scene_generate_contract', { prompt: 'funky breaks, 8 bars in 3/4' });
    expect(r.message).toContain('could not be taken back');
    expect(muted()).toBe(true);
  });

  it('a project with one scene takes the contract\'s tempo, in the same batch', async () => {
    fake = installFakeCoreS6(emptyVerse(true));
    mockGenerate.mockResolvedValueOnce(contract({ effectiveBars: 4, effectiveTimeSignature: '4/4', chords: Array.from({ length: 16 }, () => 'C:maj') }));
    const before = submits().length;
    const r = await run('scene_generate_contract', { prompt: 'bright pop', sceneId: IDS.verse });
    expect(r).toMatchObject({ success: true, changes: { bpm: 118, bpmLocked: false } });
    expect(doc()!.project.tempo).toBe(118);
    const sent = submits().slice(before) as Array<{ command: string; params: { intents?: Array<{ command: string }> } }>;
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params.intents!.map((i) => i.command)).toEqual(['project.setTempo', 'scene.setKey', 'scene.setChords', 'meta.patch']);
  });

  /** Verse with its tracks; `chords` and `genre`: what of a contract it has. */
  const verseWith = (chords: boolean, genre: string | null): void => {
    const f = new FakeCoreS6();
    const decks = f.project.decks as Array<{ scenes: Array<{ id: string; chords: { segments: unknown[] }; meta: Record<string, unknown> }> }>;
    const verse = decks[0]!.scenes.find((s) => s.id === IDS.verse)!;
    if (chords) expect(verse.chords.segments.length).toBeGreaterThan(0);
    else verse.chords = { ...verse.chords, segments: [] };
    if (genre) verse.meta['app.genre'] = genre;
    else delete verse.meta['app.genre'];
    // One scene, so that only the tracks can hold the tempo.
    for (const d of decks) d.scenes = d.scenes.filter((x) => x.id === IDS.verse);
    fake = installFakeCoreS6(f);
  };
  const sentCommands = (from: number): string[] => (submits().slice(from) as Array<{ command: string; params: { intents?: Array<{ command: string }> } }>)
    .flatMap((s) => s.params.intents?.map((i) => i.command) ?? [s.command]);
  const inPlace = { effectiveBars: 4, effectiveTimeSignature: '4/4', chords: Array.from({ length: 16 }, () => 'C:maj') };

  it.each(['Funky', null])('a scene with tracks, genre %s and no chords gets key, chords and genre; its length, meter and tempo stay', async (genre) => {
    verseWith(false, genre);
    mockGenerate.mockResolvedValueOnce(contract(inPlace));
    const [before, was, tempo] = [submits().length, scene(IDS.verse)!, doc()!.project.tempo];
    const r = await run('scene_generate_contract', { prompt: 'funky breaks' });
    expect(r).toMatchObject({ success: true, changes: { key: 'E', mode: 'minor', genre: 'Funky Breaks', bpm: tempo } });
    expect(sentCommands(before)).toEqual(['scene.setKey', 'scene.setChords', 'meta.patch']);
    const now = scene(IDS.verse)!;
    expect(now.chords.segments.length).toBeGreaterThan(0);
    expect([now.lengthBars, now.meter, now.tracks.length]).toEqual([was.lengthBars, was.meter, was.tracks.length]);
  });

  it('a scene with tracks and chords but no description gets the genre alone', async () => {
    verseWith(true, null);
    mockGenerate.mockResolvedValueOnce(contract(inPlace));
    const [before, was] = [submits().length, scene(IDS.verse)!];
    const r = await run('scene_generate_contract', { prompt: 'funky breaks' });
    expect(r).toMatchObject({ success: true, changes: { chords: null, chordsKept: true, key: was.key?.tonic ?? null } });
    expect(sentCommands(before)).toEqual(['meta.patch']);
    expect(scene(IDS.verse)).toMatchObject({ chords: was.chords, key: was.key, meta: { 'app.genre': 'Funky Breaks' } });
  });

  it('a failed generation stores no description', async () => {
    fake = installFakeCoreS6(emptyVerse());
    mockGenerate.mockResolvedValueOnce({ success: false, error: 'no model' });
    expect(await run('scene_generate_contract', { prompt: 'funky breaks' })).toMatchObject({ success: false, error: 'generation_failed' });
    expect(mockStorePrompt).not.toHaveBeenCalled();
  });

  it.each([['SIGNED_OUT', /sign in/], ['DAILY_LIMIT', /quota starts again/]] satisfies [AiRefusal, RegExp][])('a refusal of the AI service says what helps, and it is not to retry at once (%s)', async (refused, fix) => {
    fake = installFakeCoreS6(emptyVerse());
    mockGenerate.mockResolvedValueOnce({ success: false, error: 'Not today.', refused });
    const answer = await run('scene_generate_contract', { prompt: 'funky breaks' });
    expect(answer).toMatchObject({ success: false, error: 'generation_failed', message: 'The chords could not be made: Not today.', remediation: { fix: expect.stringMatching(fix) } });
    expect(mockStorePrompt).not.toHaveBeenCalled();
  });

  it('under tracks, a description that asks for another length or meter writes nothing', async () => {
    verseWith(false, null);
    mockGenerate.mockResolvedValueOnce(contract());
    const before = submits().length;
    expect(await run('scene_generate_contract', { prompt: '8 bars in 3/4' })).toMatchObject({ success: false, error: 'contract_locked' });
    expect(submits().length).toBe(before);
  });

  it('chords that arrive while the contract is generated are not overwritten', async () => {
    verseWith(false, null);
    mockGenerate.mockImplementationOnce(async () => {
      expect(await submitCoreIntents([{ command: 'scene.setChords', params: { sceneId: IDS.verse, chords: { segments: [{ start: 0, end: 15360, root: 'D', quality: 'min' }], locked: false, seed: null } } }]))
        .toMatchObject({ ok: true });
      return contract(inPlace);
    });
    expect(await run('scene_generate_contract', { prompt: 'x' })).toMatchObject({ success: false, error: 'contract_locked' });
    expect(scene(IDS.verse)!.chords.segments).toHaveLength(1);
  });

  it('Contract Locked: a scene with tracks and a contract is refused before any generation; a failed generation writes nothing', async () => {
    verseWith(true, 'Funky');
    const before = submits().length;
    expect(await run('scene_generate_contract', { prompt: 'x' })).toMatchObject({ success: false, error: 'contract_locked' });
    expect(mockGenerate).not.toHaveBeenCalled();
    uninstallFakeCoreS6();
    fake = installFakeCoreS6(emptyVerse());
    mockGenerate.mockResolvedValueOnce({ success: false, error: 'LLM down' });
    expect(await run('scene_generate_contract', { prompt: 'x' })).toMatchObject({ success: false, error: 'generation_failed' });
    expect(await run('scene_generate_contract', { prompt: '  ' })).toMatchObject({ success: false, error: 'missing_prompt' });
    expect(submits().length).toBe(before);
  });

  it('sends the contract\'s raw bpm, as the renderer\'s tempo path does (no rounding)', async () => {
    fake = installFakeCoreS6(emptyVerse(true));
    const c = contract({ effectiveBars: 4, effectiveTimeSignature: '4/4', chords: Array.from({ length: 16 }, () => 'C:maj') });
    (c.parameters as { bpm: number }).bpm = 117.6;
    mockGenerate.mockResolvedValueOnce(c);
    const before = submits().length;
    const r = await run('scene_generate_contract', { prompt: 'bright pop' });
    expect(r).toMatchObject({ success: true, changes: { bpm: 117.6, suggestedBpm: 117.6 } });
    const sent = submits().slice(before) as Array<{ params: { intents: Array<{ command: string; params: Record<string, unknown> }> } }>;
    expect(sent[0]!.params.intents.find((i) => i.command === 'project.setTempo')?.params).toEqual({ bpm: 117.6 });
  });

  it('random defaults (the LLM could not read the prompt) are applied and said so, as the panel does', async () => {
    fake = installFakeCoreS6(emptyVerse());
    mockGenerate.mockResolvedValueOnce(contract({ success: false, usedDefaults: true, effectiveBars: 4, effectiveTimeSignature: '4/4', chords: Array.from({ length: 16 }, () => 'G:maj') }));
    const r = await run('scene_generate_contract', { prompt: '???' });
    expect(r).toMatchObject({ success: true, changes: { usedDefaults: true } });
    expect(r.message).toMatch(/random defaults/);
  });
});

describe('project_create_new_engine (D-451: a separate tool; create_project unchanged)', () => {
  beforeEach(() => {
    registry.clear();
    registry.register(project_create_new_engine);
    registry.register(create_project);
  });

  it('makes and opens a core package, as New does', async () => {
    mockNewCore.mockResolvedValueOnce({ success: true, projectId: 'core:/m/New engine/Trial.sasproject', projectPath: '/m/New engine/Trial.sasproject', projectName: 'Trial' });
    const { DomainEventBus } = await import('../../../services/domain-event-bus');
    const off = DomainEventBus.getInstance().subscribe('project:created', (e) => { mockEmitted.push({ type: e.type }); });
    const r = await run('project_create_new_engine', { name: 'Trial' });
    off();
    expect(mockNewCore).toHaveBeenCalledWith({ name: 'Trial' });
    expect(r).toMatchObject({ success: true, changes: { jobId: 'job-s573', outcome: { ok: true, data: { success: true, changes: { projectId: 'core:/m/New engine/Trial.sasproject', name: 'Trial', kind: 'core' } } } } });
    expect(mockEmitted.map((e) => e.type)).toEqual(['project:created']);
  });

  it('a failed create says why', async () => {
    mockNewCore.mockResolvedValueOnce({ success: false, errorCode: 'PROJECT_CLOUD_SYNCED', error: "New projects can't be made in a cloud-synced folder" });
    const r = await run('project_create_new_engine', {});
    expect(r).toMatchObject({ changes: { outcome: { ok: false, error: expect.stringMatching(/cloud-synced/) } } });
    expect(mockNewCore).toHaveBeenCalledWith({ name: 'Untitled' });
  });
});
