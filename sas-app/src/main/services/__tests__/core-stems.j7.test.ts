/**
 * @jest-environment node
 *
 * J7 of the P5-P8 survey (S-871, app Rust-only cutover). Steve, verbatim (D-684): port everything left to the core; (D-499): "Signals & Sorcery must be able to
 * operate 100% headless for 100% of functionality".
 *
 * The stems panel on a project of the engine core (core-stems.ts, core/core-texture-handlers.ts):
 *   - `generateAudioTexture`: the gateway's Lyria generation (mocked here) with the DOCUMENT's musical context, saved
 *     machine-level; the panel places it with writeAudioClip (the core's import);
 *   - `splitStems`: the bundled splitter (mocked) on the track's package audio, each stem a muted panel track whose
 *     audio is the core's import, the panel's stem records, the source muted, ONE undo group; the temp folder removed;
 *   - `audio_texture_generate` runs its core body through the registry (an async job); `sas_split_stems` is a machine
 *     tool; the stems `generate_texture` skill is served (every host method it calls is served on core);
 *   - the `audio-texture:generate` IPC is core-aware.
 * The legacy engine and the music DB are never touched (D-452, D-488).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), listScenesInCurrentProject: jest.fn(() => []) },
}));
jest.mock('../core-first-scan', () => ({ coreFirstScanPhase: () => 'settled', coreFirstScanInFlight: () => null }));

import type { PluginHost } from '../../../shared/types/plugin-sdk.types';
import type { AudioTextureRequest, AudioTextureResult } from '../../../shared/types/audio-texture.types';
import type { OperationResult, ToolDefinition } from '../../../shared/types/tool-registry.types';
import { ToolRegistry } from '../tool-registry';
import { IntentLog } from '../intent-log';
import { JobManager } from '../job-manager';
import { runUserIntent } from '../user-intent';
import { CORE_HOST_HANDLERS, type CoreHostCall } from '../core-host-methods';
import { _resetCoreHostingForTests, _setCoreHostingEngineForTests } from '../core-plugin-hosting';
import { _setCoreStemsDepsForTests } from '../core-stems';
import { activeCoreDocument } from '../core-document-runtime';
import { findCoreScene } from '../core-document';
import { registerCorePanelDataPort, type CorePanelDataPort } from '../core-panel-data-port';
import { CORE_AWARE_IPC_CHANNELS } from '../project-write-gate';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { getSkillRegistration } from '../plugin-skill-handlers';
import { CORE_ROUTED_TOOLS, CORE_SERVED_PLUGIN_SKILLS, classifyToolForCore } from '../../tools/tool-core-classification';
import { installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { FakeSampleCore } from './fixtures/core-sample-fake';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';

type Json = Record<string, unknown>;
const STEMS = '@signalsandsorcery/stems';
const STEM_TRACK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaac1';
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-j7-'));
afterAll(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

let fake: FakeSampleCore;
let pkg: string;
const registry = ToolRegistry.getInstance();
const data = new Map<string, unknown>();
const k = (pluginId: string, sceneId: string, key: string): string => `${pluginId}|${sceneId}|${key}`;
const port: CorePanelDataPort = {
  get: async (c, s, key) => data.get(k(c.pluginId, s.kind === 'scene' ? s.sceneId : 'project', key)) ?? null,
  getAll: async (c, s) => {
    const prefix = k(c.pluginId, s.kind === 'scene' ? s.sceneId : 'project', '');
    return Object.fromEntries([...data.entries()].filter(([x]) => x.startsWith(prefix)).map(([x, v]) => [x.slice(prefix.length), v]));
  },
  set: async (c, s, key, v) => {
    data.set(k(c.pluginId, s.kind === 'scene' ? s.sceneId : 'project', key), v);
  },
  delete: async (c, s, key) => {
    data.delete(k(c.pluginId, s.kind === 'scene' ? s.sceneId : 'project', key));
  },
};
const generated: Array<{ request: AudioTextureRequest; sceneId: string | undefined; targetBars: number | undefined }> = [];
const splits: string[] = [];
const cleaned: string[] = [];

const call = (): CoreHostCall => ({ pluginId: STEMS, activeSceneId: IDS.verse, projectRef: PROJECT_REF_ID });
const handler = (name: string): ((c: CoreHostCall, a: readonly unknown[]) => Promise<unknown>) => {
  const h = CORE_HOST_HANDLERS[name];
  if (!h) throw new Error(`no core handler ${name}`);
  return h;
};
const run = (name: string, params: Json = {}): Promise<OperationResult> => registry.execute(name, params, { provenance: 'user' });

function registerTools(): void {
  registry.clear();
  for (const name of CORE_ROUTED_TOOLS) {
    const def: ToolDefinition = {
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, required: [] },
      handler: async (): Promise<OperationResult> => {
        throw new Error(`the legacy handler of ${name} ran on a core project`);
      },
    };
    registry.register(def);
  }
}

function newFake(): FakeSampleCore {
  fake = new FakeSampleCore();
  for (const d of fake.project.decks as Array<{ scenes: Json[] }>) {
    for (const s of d.scenes) {
      if (s.id !== IDS.verse) continue;
      (s.tracks as Json[]).push({
        id: STEM_TRACK, name: 'Texture', role: null, kind: 'midi', busId: null, levelDb: 0, pan: 0, muted: false, soloed: false,
        clipId: 'cccccccc-cccc-4ccc-8ccc-cccccccccc97', chain: [],
        audioClips: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbc1', source: 'audio/texture.wav', rate: 44100, startFrames: 0, offsetFrames: 0, lengthFrames: 352800, gainDb: 0 }],
        meta: { 'app.owner': STEMS }, data: {},
      });
    }
  }
  return fake;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  IntentLog.resetForTests();
  registerTools();
  data.clear();
  generated.length = 0;
  splits.length = 0;
  cleaned.length = 0;
  pkg = fs.mkdtempSync(path.join(tmpRoot, 'pkg-'));
  fs.mkdirSync(path.join(pkg, 'audio'));
  fs.writeFileSync(path.join(pkg, 'audio', 'texture.wav'), 'RIFF-texture');
  installFakeCore(newFake(), { path: pkg });
  _setCoreHostingEngineForTests(async () => fake);
  _resetCoreHostingForTests();
  registerCorePanelDataPort(port);
  _setCoreStemsDepsForTests({
    generate: async (request, sceneId, targetBars): Promise<AudioTextureResult> => {
      generated.push({ request, sceneId, targetBars });
      const raw = path.join(tmpRoot, `raw-${generated.length}.wav`);
      const processed = path.join(tmpRoot, `processed-${generated.length}.wav`);
      fs.writeFileSync(raw, 'RIFF-raw');
      fs.writeFileSync(processed, 'RIFF-processed');
      return { success: true, rawFilePath: raw, processedFilePath: processed, fileName: 'x.wav', cuePoints: { beats: [0, 22050], bpm: 120 } as never, rawCuePoints: null, inputStartSample: 0 };
    },
    split: async (input) => {
      splits.push(input);
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'stems-'));
      const stems = (['vocals', 'drums', 'bass', 'other'] as const).map((stemType) => {
        const filePath = path.join(dir, `${stemType}.wav`);
        fs.writeFileSync(filePath, `RIFF-${stemType}`);
        return { stemType, filePath };
      });
      return { success: true, stems };
    },
    cleanup: async (dir) => {
      cleaned.push(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  });
});

afterEach(() => {
  _setCoreStemsDepsForTests(null);
  uninstallFakeCore();
  _setCoreHostingEngineForTests(null);
  registerCorePanelDataPort(null);
  registry.clear();
  jest.restoreAllMocks();
});

describe('J7: the ledgers', () => {
  it('the stems host methods are routed, the tools served, the skill served, the IPC core-aware', () => {
    expect(classifyHostMethodForCore('generateAudioTexture')).toEqual({ core: 'route' });
    expect(classifyHostMethodForCore('splitStems')).toEqual({ core: 'route' });
    expect(classifyToolForCore('audio_texture_generate')).toEqual({ core: 'native', route: 'core' });
    expect(classifyToolForCore('sas_split_stems')).toEqual({ core: 'native', route: 'as-is', why: 'machine' });
    expect(CORE_SERVED_PLUGIN_SKILLS.has('plugin:@signalsandsorcery/stems:generate_texture')).toBe(true);
    expect(CORE_AWARE_IPC_CHANNELS.has('audio-texture:generate')).toBe(true);
  });
});

describe('J7: generateAudioTexture on core', () => {
  it("asks Lyria with the document's context and answers the processed file, its cue points and the raw one", async () => {
    const r = (await handler('generateAudioTexture')(call(), [{ prompt: 'dusty tape pad' }])) as Json;
    expect(generated).toHaveLength(1);
    const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    expect(generated[0]).toMatchObject({ sceneId: IDS.verse, targetBars: scene.lengthBars, request: { description: 'dusty tape pad', chords: [], bpm: activeCoreDocument()!.doc.project.tempo, time_sig: `${scene.meter.num}/${scene.meter.den}` } });
    expect(r.filePath).toBe(path.join(tmpRoot, 'processed-1.wav'));
    expect(r.rawFilePath).toBe(path.join(tmpRoot, 'raw-1.wav'));
    expect(r.cuePoints).toMatchObject({ beats: [0, 22050] });
    expect(fake.adds).toEqual([]); // nothing placed: the panel places it with writeAudioClip
  });

  it('refuses an empty prompt; a failed generation is ENGINE_ERROR, unless the service said why', async () => {
    await expect(handler('generateAudioTexture')(call(), [{ prompt: ' ' }])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    _setCoreStemsDepsForTests({ generate: async () => ({ success: false, error: '401 unauthorized' }) });
    await expect(handler('generateAudioTexture')(call(), [{ prompt: 'pad' }])).rejects.toMatchObject({ code: 'ENGINE_ERROR' });
    _setCoreStemsDepsForTests({ generate: async () => ({ success: false, error: 'Who are you?', refused: 'SIGNED_OUT' }) });
    await expect(handler('generateAudioTexture')(call(), [{ prompt: 'pad' }])).rejects.toMatchObject({ code: 'NOT_AUTHENTICATED', message: 'Who are you?' });
  });
});

describe('J7: splitStems on core', () => {
  it("splits the track's package audio into four muted panel tracks (the core's imports), records them, mutes the source, one group", async () => {
    const before = fake.submits().length;
    // As pluginHost:invoke runs a mutating method: inside the panel's user intent (user-intent.ts pluginHostIntentHandler)
    const r = (await runUserIntent(`pluginHost:${STEMS}.splitStems`, {}, () => handler('splitStems')(call(), [STEM_TRACK]))) as { stems: Array<{ stemType: string; track: { id: string; dbId: string } }> };
    expect(splits).toEqual([path.join(pkg, 'audio', 'texture.wav')]);
    expect(r.stems.map((s) => s.stemType)).toEqual(['vocals', 'drums', 'bass', 'other']);
    const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    for (const s of r.stems) {
      const t = scene.tracks.find((x) => x.id === s.track.id)!;
      expect(t.name).toBe(`Texture (${s.stemType})`);
      expect(t.muted).toBe(true);
      expect(t.audioClips).toHaveLength(1);
      expect(data.get(k(STEMS, IDS.verse, `track:${s.track.dbId}:stem_type`))).toBe(s.stemType);
      expect(data.get(k(STEMS, IDS.verse, `track:${s.track.dbId}:stem_parent`))).toBe(STEM_TRACK);
    }
    expect(fake.adds.map((a) => path.basename(String(a.filePath)))).toEqual(['vocals.wav', 'drums.wav', 'bass.wav', 'other.wav']);
    expect(scene.tracks.find((x) => x.id === STEM_TRACK)!.muted).toBe(true);
    expect(new Set(fake.submits().slice(before).map((x) => x.group)).size).toBe(1);
    expect(cleaned).toHaveLength(1);
    expect(fs.existsSync(cleaned[0]!)).toBe(false);
  });

  it('#579: a split refused for disk space reaches the panel with the reason + remedy and details.reason DISK_SPACE', async () => {
    const why = 'Not enough free disk space to split this audio into stems. Free up space on the disk (empty the Trash, or delete old renders, exports and downloads you no longer need), then try again. System requirements: https://signalsandsorcery.com/system-requirements/';
    _setCoreStemsDepsForTests({ split: async () => ({ success: false, stems: [], errorCode: 'DISK_SPACE', error: why }) });
    await expect(handler('splitStems')(call(), [STEM_TRACK])).rejects.toMatchObject({
      code: 'ENGINE_ERROR',
      message: `Stem splitting failed: ${why}`,
      details: { reason: 'DISK_SPACE' },
    });
  });

  it('a track with no audio is refused before the splitter runs; another panel\'s track is not owned', async () => {
    fs.rmSync(path.join(pkg, 'audio', 'texture.wav'));
    await expect(handler('splitStems')(call(), [STEM_TRACK])).rejects.toMatchObject({ code: 'ENGINE_ERROR', message: expect.stringMatching(/no audio file to split/) });
    await expect(handler('splitStems')(call(), [IDS.lead])).rejects.toBeTruthy();
    expect(splits).toEqual([]);
  });
});

describe('J7: audio_texture_generate on core (the registry door)', () => {
  it("runs its core body as an async job with the document's context; nothing is placed", async () => {
    const r = await run('audio_texture_generate', { description: 'airy choir swell', sceneId: IDS.verse });
    expect(r.success).toBe(true);
    const jobId = String(r.changes?.jobId ?? '');
    const st = await JobManager.getInstance().waitForCompletion(jobId, 10_000);
    expect(st.status).toBe('completed');
    const scene = findCoreScene(activeCoreDocument()!.doc.project, IDS.verse)!.scene;
    expect(generated[0]).toMatchObject({ sceneId: IDS.verse, request: { description: 'airy choir swell', bar_count: scene.lengthBars, chords: [] } });
    expect(fake.adds).toEqual([]);
  });

  it('an empty description is a validation failure, no job', async () => {
    const r = await run('audio_texture_generate', { description: '' });
    expect(r).toMatchObject({ success: false, error: 'validation_failed' });
    expect(generated).toEqual([]);
  });
});

describe('J7: the stems generate_texture skill calls only host methods served on core', () => {
  it('createTrack, generateAudioTexture, writeAudioClip, setTrackVolume, setCuePoints (and deleteTrack on failure)', async () => {
    const reg = getSkillRegistration(STEMS, 'generate_texture');
    expect(reg).toBeDefined();
    const called = new Set<string>();
    const impl: Record<string, (...a: never[]) => unknown> = {
      createTrack: async () => ({ id: 't1', dbId: 't1', name: 'texture' }),
      generateAudioTexture: async () => ({ filePath: '/tmp/x.wav', durationSeconds: 8, cuePoints: { beats: [0], bpm: 120 } }),
      writeAudioClip: async () => undefined,
      setTrackVolume: async () => undefined,
      setCuePoints: async () => undefined,
      deleteTrack: async () => undefined,
    };
    const host = new Proxy(impl, {
      get(target, prop: string | symbol): unknown {
        if (typeof prop !== 'string' || !(prop in target)) return undefined;
        return (...a: never[]): unknown => {
          called.add(prop);
          return target[prop]!(...a);
        };
      },
    }) as unknown as PluginHost;
    const ok = await reg!.handler({ prompt: 'warm pad' }, host);
    expect(ok.success).toBe(true);
    impl.generateAudioTexture = async () => {
      throw new Error('boom');
    };
    const failed = await reg!.handler({ prompt: 'warm pad' }, host);
    expect(failed.success).toBe(false);
    expect([...called].sort()).toEqual(['createTrack', 'deleteTrack', 'generateAudioTexture', 'setCuePoints', 'setTrackVolume', 'writeAudioClip']);
    expect([...called].filter((m) => classifyHostMethodForCore(m).core === 'unsupported')).toEqual([]);
  });
});
