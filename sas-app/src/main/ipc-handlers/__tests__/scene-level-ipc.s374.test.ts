/**
 * @jest-environment node
 *
 * S-374 (D-166) — the scene card's fader and the agents share ONE path: the `scene:setLevel` IPC runs
 * the `scene_set_level` tool through the real ToolRegistry (provenance 'user'), which goes through
 * the scene-level service. Over the real IPC handlers, the real tool, the real service on the test DB
 * and a fake engine with the S-374 shapes:
 *   - the card's set: stored, sent to the scene folder, `scene:level-changed` emitted (user);
 *   - validation: out of range / not a number refused, nothing stored;
 *   - an engine from before S-374: the tool refuses with a clear message; getLevels reports 'no';
 *   - an agent naming the scene by its DB id or its engine id;
 *   - sas_inspect_scene's `levelDb` read (via the store) and the WAV export gain stage.
 * S-591C (item 4): the service no longer keeps levels (no legacy project is ever bound, so it refuses every set
 * 'no_project'); the cases left are the ones that answer before it (validation, a foreign scene) and the export stage.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type Database from 'better-sqlite3';

import type { BridgeResult, SceneInfo } from '../../../audio-engine/bridge-interface';

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler): void => void handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: (): unknown[] => [], fromWebContents: (): null => null },
  app: { getPath: (): string => '/tmp/sas-test', on: jest.fn(), once: jest.fn() },
}));
jest.mock('electron-store', () => ({
  __esModule: true,
  default: function MockStore(): { get: () => undefined; set: () => void; delete: () => void } {
    return { get: (): undefined => undefined, set: (): void => undefined, delete: (): void => undefined };
  },
}));
let mockProjectId: string | null = null;
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: {
    getCurrentProject: (): { id: string; name: string } | null => (mockProjectId ? { id: mockProjectId, name: 'the-endless-stair' } : null),
    resolveBoundProject: (): { id: string; name: string } | null => (mockProjectId ? { id: mockProjectId, name: 'the-endless-stair' } : null),
    on: jest.fn(),
  },
}));
// Never a live engine (CLAUDE.md): every engine call reaches this fake.
const mockEngine = {
  scenes: [] as Array<{ id: string; name: string }>,
  volumes: new Map<string, number>(),
  supported: true,
  async getSceneList(): Promise<BridgeResult<SceneInfo[]>> {
    return { ok: true, data: mockEngine.scenes.map((s) => ({ ...s, muted: false, solo: false, trackIds: [] })) };
  },
  async sceneSetVolume(sceneId: string, volumeDb: number): Promise<BridgeResult<{ success: boolean; volumeDb: number }>> {
    if (!mockEngine.supported) return { ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' };
    if (!mockEngine.scenes.some((s) => s.id === sceneId)) return { ok: false, error: 'no scene', errorCode: 'SCENE_NOT_FOUND' };
    mockEngine.volumes.set(sceneId, volumeDb);
    return { ok: true, data: { success: true, volumeDb } };
  },
  async sceneGetVolume(sceneId: string): Promise<BridgeResult<{ volumeDb: number }>> {
    if (!mockEngine.supported) return { ok: false, error: 'Method not found', errorCode: 'METHOD_NOT_FOUND' };
    if (!mockEngine.scenes.some((s) => s.id === sceneId)) return { ok: false, error: 'no scene', errorCode: 'SCENE_NOT_FOUND' };
    return { ok: true, data: { volumeDb: mockEngine.volumes.get(sceneId) ?? 0 } };
  },
  async performanceDeckSetGain(gain: number): Promise<BridgeResult<{ success: boolean; gain: number }>> {
    return { ok: true, data: { success: true, gain } };
  },
};
jest.mock('../../../audio-engine/engine-client', () => ({
  ...(jest.requireActual('../../../audio-engine/engine-client') as object),
  getSharedEngine: jest.fn(async () => mockEngine),
}));

import { createTestDatabase, seedProject, seedScene } from '../../../test/helpers/create-test-database';
import { decodePcm, readWavInfo } from '../../utils/wav-internals';
import { DomainEventBus } from '../../services/domain-event-bus';
import { ToolRegistry } from '../../services/tool-registry';
import { readSceneLevelDb, writeSceneLevelDb } from '../../services/scene-level-store';
import { SceneLevelService, __setSceneLevelServiceForTests, applySceneLevelToFile } from '../../services/scene-level-service';
import { scene_set_level } from '../../tools/scene-level-tools';
import { registerSceneHandlers } from '../scene';
import type { DomainEvent } from '../../../shared/types/domain-events';

const call = (channel: string, ...args: unknown[]): Promise<unknown> => {
  const fn = handlers.get(channel);
  if (!fn) throw new Error(`no handler for ${channel}`);
  return fn({ sender: { id: 1 } }, ...args);
};

let db: Database.Database;
let verse: string;
let chorus: string;
let events: DomainEvent[];
let unsubscribe: () => void;

beforeAll(() => {
  registerSceneHandlers();
  ToolRegistry.getInstance().register(scene_set_level);
});

beforeEach(async () => {
  db = await createTestDatabase();
  mockProjectId = seedProject(db, { name: 'the-endless-stair' }).id;
  verse = seedScene(db, mockProjectId, { name: 'Verse', display_name: 'Verse' }).id;
  chorus = seedScene(db, mockProjectId, { name: 'Chorus', display_name: 'Chorus' }).id;
  mockEngine.scenes = [
    { id: '1001', name: verse },
    { id: '1002', name: chorus },
  ];
  mockEngine.volumes.clear();
  mockEngine.supported = true;
  __setSceneLevelServiceForTests(
    new SceneLevelService({ engine: async () => mockEngine })
  );
  events = [];
  unsubscribe = DomainEventBus.getInstance().subscribe('scene:level-changed', (e: DomainEvent) => void events.push(e));
});
afterEach(() => {
  unsubscribe();
  __setSceneLevelServiceForTests(null);
  db.close();
});

describe('the scene card (scene:setLevel → the tool → the service)', () => {

  it.each([[7], [-61], [Number.NaN], ['loud'], [null]])('refuses levelDb=%p, storing nothing', async (value) => {
    const reply = (await call('scene:setLevel', verse, value)) as { success: boolean; error?: string };
    expect(reply.success).toBe(false);
    expect(reply.error).toBe('validation_failed');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM plugin_data`).get()).toEqual({ n: 0 });
  });

});

describe('the agent tool', () => {

  it('a scene of another project is not this project\'s (refused, nothing stored)', async () => {
    const other = seedProject(db, { name: 'SecondRain' }).id;
    const foreign = seedScene(db, other, { name: 'Foreign' }).id;
    mockEngine.scenes = []; // the selector finds nothing in the engine either
    const res = await ToolRegistry.getInstance().execute('scene_set_level', { scene: foreign, levelDb: -3 }, { provenance: 'agent' });
    expect(res.success).toBe(false);
    expect(readSceneLevelDb(db, other, foreign)).toBe(0);
  });
});

describe('the WAV export gain stage (the exported file is what you hear)', () => {
  const SR = 8000;
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-s374-wav-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function writeConstWav(file: string, value: number, frames = 800): void {
    const fmt = Buffer.alloc(24);
    fmt.write('fmt ', 0, 'ascii');
    fmt.writeUInt32LE(16, 4);
    fmt.writeUInt16LE(1, 8);
    fmt.writeUInt16LE(2, 10);
    fmt.writeUInt32LE(SR, 12);
    fmt.writeUInt32LE(SR * 6, 16);
    fmt.writeUInt16LE(6, 20);
    fmt.writeUInt16LE(24, 22);
    const data = Buffer.alloc(frames * 6);
    const v = Math.round(value * 8388607);
    for (let i = 0; i < frames * 2; i++) data.writeIntLE(v, i * 3, 3);
    const head = Buffer.alloc(12);
    head.write('RIFF', 0, 'ascii');
    head.writeUInt32LE(4 + fmt.length + 8 + data.length, 4);
    head.write('WAVE', 8, 'ascii');
    const dh = Buffer.alloc(8);
    dh.write('data', 0, 'ascii');
    dh.writeUInt32LE(data.length, 4);
    fs.writeFileSync(file, Buffer.concat([head, fmt, dh, data]));
  }

  it('−6.02 dB halves every sample; 0 dB leaves the file byte-identical', async () => {
    const file = path.join(dir, 'scene.wav');
    writeConstWav(file, 0.5);
    const original = fs.readFileSync(file);
    await applySceneLevelToFile(file, 0);
    expect(fs.readFileSync(file).equals(original)).toBe(true);
    await applySceneLevelToFile(file, 20 * Math.log10(0.5));
    const { buffer, info } = await readWavInfo(file);
    const samples = decodePcm(buffer, info);
    expect(info.bitDepth).toBe(24);
    expect(Math.max(...samples)).toBeCloseTo(0.25, 4);
    expect(Math.min(...samples)).toBeCloseTo(0.25, 4);
    expect(fs.existsSync(`${file}.scene-level.tmp`)).toBe(false);
  });

  it('the level the exports read is the stored one (sas_inspect_scene reads the same store)', () => {
    writeSceneLevelDb(db, mockProjectId as string, verse, -2.25);
    expect(readSceneLevelDb(db, mockProjectId as string, verse)).toBe(-2.25);
  });
});
