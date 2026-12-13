/**
 * @jest-environment node
 *
 * S-573: the contract prompt's `contract-prompt:generate` on a project of the new engine reads the scene's meter and
 * the sibling scenes from the project DOCUMENT (the music DB holds no rows for it: the meter read fell back to 4/4, so
 * a 3/4 scene got a 4/4 grid, and the siblings were whatever legacy project was still bound). The legacy path is
 * unchanged (setup-handlers.test.ts covers it).
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';

type Handler = (event: unknown, params: Record<string, unknown>) => Promise<unknown>;
const handlers = new Map<string, Handler>();
jest.mock('electron', () => ({
  ipcMain: { handle: (channel: string, fn: Handler) => handlers.set(channel, fn) },
  BrowserWindow: { getAllWindows: () => [] },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called on a core project');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
const mockGetProjectScenes = jest.fn(async () => {
  throw new Error('the legacy binding was read on a core project');
});
jest.mock('../../../music-engine/services/project-binding-service', () => ({
  projectBindingService: { getCurrentProject: jest.fn(() => null), getProjectScenes: () => mockGetProjectScenes(), getSceneMusicalContext: jest.fn() },
}));
const mockGenerate = jest.fn(async (..._args: unknown[]) => ({ success: true, parameters: { bpm: 100, key: { tonic: 'C', mode: 'major' }, style: 'pop', genre: null }, chords: ['C:maj'] }));
jest.mock('../../../music-engine/services/contract-prompt-service', () => ({
  generateContractFromPrompt: (...args: unknown[]) => mockGenerate(...args),
}));

import { FakeCoreS6, installFakeCoreS6, uninstallFakeCoreS6 } from '../../services/__tests__/fixtures/core-s6-fake-core';
import { IDS } from '../../services/__tests__/fixtures/core-s3-transcripts';
import { registerContractAndBulkHandlers } from '../contract-and-bulk';

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  handlers.clear();
  mockGenerate.mockClear();
  registerContractAndBulkHandlers();
});

afterEach(() => {
  uninstallFakeCoreS6();
  jest.restoreAllMocks();
});

describe('contract-prompt:generate on a core project', () => {
  it("passes the scene's own meter and the document's siblings; never the legacy binding", async () => {
    const f = new FakeCoreS6();
    const verse = (f.project.decks as Array<{ scenes: Array<Record<string, unknown>> }>)[0]!.scenes.find((s) => s.id === IDS.verse)!;
    verse.meter = { num: 3, den: 4 };
    installFakeCoreS6(f);
    const r = await handlers.get('contract-prompt:generate')!({}, { prompt: 'a waltz', bars: 4, sceneId: IDS.verse });
    expect(r).toMatchObject({ success: true });
    const [, , siblings, opts] = mockGenerate.mock.calls[0]!;
    expect(opts).toMatchObject({ timeSignature: '3/4' });
    expect(siblings).toEqual([{ name: 'Chorus', key: 'A', mode: 'minor', genre: null }]);
    expect(mockGetProjectScenes).not.toHaveBeenCalled();
  });

  it("a caller's explicit meter still wins (the Meter selector's regeneration)", async () => {
    installFakeCoreS6(new FakeCoreS6());
    await handlers.get('contract-prompt:generate')!({}, { prompt: 'x', bars: 4, sceneId: IDS.verse, timeSignature: '6/8' });
    expect(mockGenerate.mock.calls[0]![3]).toMatchObject({ timeSignature: '6/8' });
  });
});
