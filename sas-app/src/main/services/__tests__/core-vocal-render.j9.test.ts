/**
 * @jest-environment node
 *
 * J9 (S-871): the text2voice panel's renderVocalLine on a project of the engine core (core-vocal-render.ts): the same
 * render (the seam stands in for the bundled audio tool) into the machine-level `<userData>/audio/vocal_renders`
 * folder; no music-DB row is read, nothing is sent to the core, no file is written into the package.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../audio-engine/engine-client', () => ({
  getSharedEngine: jest.fn(() => {
    throw new Error('the legacy engine was called');
  }),
  onSharedEngineEvent: jest.fn(() => () => undefined),
}));
const mockUserData = { dir: '/nonexistent' };
jest.mock('../../../shared/paths', () => ({
  ...jest.requireActual<typeof import('../../../shared/paths')>('../../../shared/paths'),
  getConsistentUserDataPath: () => mockUserData.dir,
}));

import { dispatchCoreHostMethod, CORE_HOST_HANDLERS } from '../core-host-methods';
import { classifyHostMethodForCore } from '../plugin-host-core-classification';
import { CORE_VOCAL_RENDER_HANDLERS, _setCoreVocalRendererForTests } from '../core-vocal-render';
import { FakeCore, installFakeCore, uninstallFakeCore } from './fixtures/core-s4-fake-core';
import { IDS, PROJECT_REF_ID } from './fixtures/core-s3-transcripts';
import { getCurrentCoreProject } from '../core-project-state';
import { PluginError, type RenderVocalLineRequest, type RenderVocalLineResult } from '../../../shared/types/plugin-sdk.types';

const T2V = '@signalsandsorcery/text2voice';
let fake: FakeCore;
let dir: string;
const asked: Array<{ request: RenderVocalLineRequest; outputDir: string; userDataDir: string }> = [];

const request: RenderVocalLineRequest = { syllables: [{ text: 'la', midiNote: 60, startSec: 0, durationSec: 0.5 } as never], durationSec: 1, ttsVoice: 'Samantha' };

function run(args: unknown[], projectRef: string = PROJECT_REF_ID): Promise<unknown> {
  const p = dispatchCoreHostMethod({ pluginId: T2V, activeSceneId: IDS.verse, projectRef }, 'renderVocalLine', args);
  if (p === null) throw new Error('renderVocalLine is not routed');
  return p;
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j9-'));
  mockUserData.dir = dir;
  asked.length = 0;
  fake = installFakeCore(new FakeCore());
  _setCoreVocalRendererForTests(async (req, outputDir, userDataDir): Promise<RenderVocalLineResult> => {
    asked.push({ request: req, outputDir, userDataDir });
    fs.mkdirSync(outputDir, { recursive: true });
    const filePath = path.join(outputDir, 'vox-1-1.wav');
    fs.writeFileSync(filePath, 'RIFF');
    return { filePath, durationSec: req.durationSec, unvoicedIndices: [] };
  });
});

afterEach(() => {
  _setCoreVocalRendererForTests(null);
  uninstallFakeCore();
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

describe('renderVocalLine on core (J9)', () => {
  it('is routed to its core handler', () => {
    expect(classifyHostMethodForCore('renderVocalLine')).toEqual({ core: 'route' });
    expect(CORE_HOST_HANDLERS.renderVocalLine).toBe(CORE_VOCAL_RENDER_HANDLERS.renderVocalLine);
  });

  it('renders the line into <userData>/audio/vocal_renders, never the package; no DB, no core call', async () => {
    const before = fake.calls.length;
    const r = (await run([request])) as RenderVocalLineResult;
    expect(asked).toEqual([{ request, outputDir: path.join(dir, 'audio', 'vocal_renders'), userDataDir: dir }]);
    expect(r).toEqual({ filePath: path.join(dir, 'audio', 'vocal_renders', 'vox-1-1.wav'), durationSec: 1, unvoicedIndices: [] });
    const pkg = getCurrentCoreProject()!.path;
    expect(r.filePath.startsWith(pkg)).toBe(false);
    expect(fake.calls.length).toBe(before);
  });

  it('a bad request is a validation error; a render failure is the legacy ENGINE_ERROR words', async () => {
    await expect(run([{}])).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    _setCoreVocalRendererForTests(async () => {
      throw new Error('no voice');
    });
    const e = await run([request]).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PluginError);
    expect(e).toMatchObject({ code: 'ENGINE_ERROR', message: 'Failed to render vocal line: no voice' });
  });

  it('a call from another project is refused before anything renders', async () => {
    await expect(run([request], 'core:/elsewhere.sasproject')).rejects.toBeInstanceOf(PluginError);
    expect(asked).toEqual([]);
  });
});
