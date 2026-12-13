/**
 * @jest-environment node
 *
 * S-333 (the app half of S-241): what an agent is told when a start is refused because audio renders (the engine's
 * RENDER_IN_PROGRESS, or the app's render-lock codes) or a plugin holds the engine — busy, retry later, never
 * "engine unreachable" and never a bare code without a remediation:
 *   dsl_play / deck_play / audio_test_tone / sample_preview (immediate start) → render_in_progress,
 *   retryable; a bar-quantised sample_preview start refused after the tool returned → an info notice (not dropped).
 * Real in-memory SQLite for the project gate; runDeckPlay, the engine and the arrangement runtime are fakes.
 */
import Database from 'better-sqlite3';

let testDb: Database.Database;

const mockRunDeckPlay = jest.fn();
jest.mock('../../ipc-handlers/deck', () => ({ runDeckPlay: (...a: unknown[]) => mockRunDeckPlay(...a) }));

const mockEngine = {
  testTone: jest.fn(),
  previewStopAndReset: jest.fn(),
  previewLoadFile: jest.fn(),
  previewPlay: jest.fn(),
  deckGetState: jest.fn(),
};
jest.mock('../../../audio-engine/engine-client', () => ({ getSharedEngine: jest.fn(async () => mockEngine) }));

const mockProjectBindingService = { getCurrentProject: jest.fn() };
jest.mock('../../../music-engine/services/project-binding-service', () => ({ projectBindingService: mockProjectBindingService }));

jest.mock('../lib/prerequisites', () => {
  const actual = jest.requireActual<typeof import('../lib/prerequisites')>('../lib/prerequisites');
  return {
    ...actual,
    requireActiveScene: jest.fn(() => ({ ok: true, sceneId: 'scene-1' })),
    requireSceneHasTracks: jest.fn(async () => ({ ok: true })),
    requireTransitionNotRendering: jest.fn(async () => ({ ok: true })),
  };
});

const mockGetAllSamples = jest.fn();
jest.mock('../../services/sample-library-service', () => ({
  getSampleLibraryService: () => ({ getAllSamples: () => mockGetAllSamples(), getFilteredSamples: () => [] }),
}));
const mockDefer = jest.fn();
const mockSecondsUntil = jest.fn();
jest.mock('../../services/preview-quantize', () => ({
  cancelPendingPreviewStart: jest.fn(),
  deferPreviewStart: (...a: unknown[]) => mockDefer(...a),
  secondsUntilNextBoundary: (...a: unknown[]) => mockSecondsUntil(...a),
}));
const mockToastInfo = jest.fn();
jest.mock('../../toast-helper', () => ({ toast: { info: (...a: unknown[]) => mockToastInfo(...a) }, showToast: jest.fn() }));

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { playRefusalRemediation } from '../lib/play-takeover-remediation';
import { dsl_play } from '../transport-controls';
import { deck_play } from '../deck-operations';
import { audio_test_tone } from '../audio-routing-tools';
import { sample_preview } from '../sample-tools';
import { createTestDatabase, seedProject } from '../../../test/helpers/create-test-database';

let tmpDir: string;

beforeEach(async () => {
  jest.clearAllMocks();
  testDb = await createTestDatabase();
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sas-s333-'));
  const project = seedProject(testDb);
  mockProjectBindingService.getCurrentProject.mockReturnValue({ id: project.id, name: project.name });
  mockEngine.previewStopAndReset.mockResolvedValue({ ok: true });
  mockEngine.previewLoadFile.mockResolvedValue({ ok: true, data: { success: true } });
  mockEngine.previewPlay.mockResolvedValue({ ok: true });
  mockEngine.deckGetState.mockResolvedValue({ ok: true, data: { state: 'stopped' } });
  mockSecondsUntil.mockReturnValue(0);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(async () => {
  jest.restoreAllMocks();
  testDb.close();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

const RENDER_REPLY = { success: false, error: 'Audio is rendering right now — press Play when it finishes', code: 'TRANSITION_RENDER_IN_PROGRESS' };

describe('playRefusalRemediation', () => {
  it.each(['TRANSITION_RENDER_IN_PROGRESS', 'RENDER_IN_PROGRESS', 'ARRANGEMENT_RENDER_LOCKED'])('%s → render_in_progress, retryable', (code: string) => {
    expect(playRefusalRemediation(code)).toMatchObject({ category: 'render_in_progress', retryable: true, fix: expect.stringMatching(/same call again/) });
  });

  it('a plugin loading → retryable; the S-264c takeovers unchanged; anything else → undefined', () => {
    expect(playRefusalRemediation('ENGINE_BUSY_PLUGIN_LOADING')).toMatchObject({ retryable: true, reason: expect.stringMatching(/plugin is loading/) });
    expect(playRefusalRemediation('ARRANGEMENT_TOOK_OUTPUT')).toMatchObject({ retryable: false, mcp: { tool: 'arrangement_stop' } });
    expect(playRefusalRemediation('PLAY_SUPERSEDED')).toMatchObject({ retryable: false, mcp: { tool: 'deck_stop_all' } });
    expect(playRefusalRemediation('GRAPH_NOT_READY')).toBeUndefined();
    expect(playRefusalRemediation(undefined)).toBeUndefined();
  });
});

describe('play tools refused while audio renders', () => {
  it('dsl_play: the code and a render_in_progress remediation', async () => {
    mockRunDeckPlay.mockResolvedValue(RENDER_REPLY);
    const r = await dsl_play.handler({});
    expect(r).toMatchObject({ success: false, error: 'TRANSITION_RENDER_IN_PROGRESS', remediation: { category: 'render_in_progress', retryable: true } });
  });

  it('deck_play: the same; a plugin loading is retryable too', async () => {
    mockRunDeckPlay.mockResolvedValueOnce(RENDER_REPLY);
    expect(await deck_play.handler({ deckId: 'loop-a' })).toMatchObject({
      success: false,
      error: 'TRANSITION_RENDER_IN_PROGRESS',
      remediation: { category: 'render_in_progress', retryable: true },
    });
    mockRunDeckPlay.mockResolvedValueOnce({ success: false, error: 'A plugin is still loading', code: 'ENGINE_BUSY_PLUGIN_LOADING' });
    expect(await deck_play.handler({ deckId: 'loop-a' })).toMatchObject({ error: 'ENGINE_BUSY_PLUGIN_LOADING', remediation: { retryable: true } });
  });

  it('audio_test_tone: the engine refusal code comes through — render_in_progress, not engine_unreachable', async () => {
    mockEngine.testTone.mockResolvedValueOnce({ success: false, error: 'audio.testTone is refused while an offline render runs', errorCode: 'RENDER_IN_PROGRESS' });
    expect(await audio_test_tone.handler({})).toMatchObject({
      success: false,
      error: 'RENDER_IN_PROGRESS',
      remediation: { category: 'render_in_progress', retryable: true },
    });
    mockEngine.testTone.mockResolvedValueOnce({ success: false, error: 'no output device' });
    expect(await audio_test_tone.handler({})).toMatchObject({ error: 'no output device', remediation: { category: 'engine_unreachable' } });
  });
});

describe('sample_preview refused while audio renders', () => {
  async function aSample(): Promise<string> {
    const wav = path.join(tmpDir, 'kick_lofi_90.wav');
    await fs.writeFile(wav, 'RIFF');
    mockGetAllSamples.mockReturnValue([{ id: 's1', filename: 'kick_lofi_90.wav', category: 'drums', filePath: wav }]);
    return wav;
  }

  it('an immediate start: render_in_progress, retryable (was engine_unreachable)', async () => {
    await aSample();
    mockEngine.previewPlay.mockResolvedValueOnce({ ok: false, error: 'preview.play is refused while an offline render runs', errorCode: 'RENDER_IN_PROGRESS' });
    expect(await sample_preview.handler({ sample: 'lofi kick' })).toMatchObject({
      success: false,
      error: 'RENDER_IN_PROGRESS',
      remediation: { category: 'render_in_progress', retryable: true },
    });
  });

  it('a bar-quantised start refused after the tool returned: an info notice, never dropped silently', async () => {
    await aSample();
    mockSecondsUntil.mockReturnValue(1.5);
    const r = await sample_preview.handler({ sample: 'lofi kick' });
    expect(r).toMatchObject({ success: true, changes: { quantized: true } });
    const [, fire] = mockDefer.mock.calls[0] as [number, () => Promise<void>];
    mockEngine.previewPlay.mockResolvedValueOnce({ ok: false, error: 'refused', errorCode: 'RENDER_IN_PROGRESS' });
    await fire();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(mockToastInfo).toHaveBeenCalledWith('One moment', expect.stringMatching(/rendering/), 4000);
  });
});
