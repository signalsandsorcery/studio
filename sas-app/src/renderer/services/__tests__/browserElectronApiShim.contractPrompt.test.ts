/**
 * Focused unit tests for browserContractPrompt (gateway-backed contractPrompt.generate)
 * and browserElectronApiShim's binding.saveProjectAs / newProject / listProjects contract.
 */
import { GEMINI_MODELS } from '../../../shared/config/llm-models';
import { describe, it, expect, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { generateContractPromptViaGateway } from '../browserContractPrompt';

describe('browserContractPrompt.generateContractPromptViaGateway', () => {
  it('rejects empty prompt cleanly without calling gateway', async () => {
    const caller = jest.fn<any>();
    const res = await generateContractPromptViaGateway({ prompt: '   ' }, caller);
    expect(res).toEqual({ success: false, error: 'Prompt is required' });
    expect(caller).not.toHaveBeenCalled();
  });

  it('returns structured error when gateway call fails (e.g. unauthenticated)', async () => {
    const caller = jest.fn<any>(async () => ({
      success: false,
      error: 'Please sign in to use Signals & Sorcery AI features.',
      status: 401,
      errorCategory: 'no_token',
    }));
    const res = await generateContractPromptViaGateway({ prompt: 'dark dubstep 140 bpm' }, caller);
    expect(res.success).toBe(false);
    if (!('error' in res)) throw new Error('Expected a gateway error');
    expect(res.error).toMatch(/sign in/i);
  });

  it('parses gateway JSON into preload contractPrompt.generate shape', async () => {
    const caller = jest.fn<any>(async () => ({
      success: true,
      data: {
        choices: [
          {
            message: {
              content:
                '```json\n{"bpm":140,"key":{"tonic":"F#","mode":"minor"},"style":"dark dubstep","genre":"dubstep","chords":["F#m","D","A","E"]}\n```',
            },
          },
        ],
      },
    }));

    const res = await generateContractPromptViaGateway(
      { prompt: 'dark dubstep', bars: 4, timeSignature: '4/4' },
      caller,
    );
    expect(caller).toHaveBeenCalledWith(
      '/v1/gemini/chat/completions',
      expect.objectContaining({ model: GEMINI_MODELS.LIGHTWEIGHT }),
      'POST',
    );
    const expectedChords = [
      'F#:min', 'F#:min', 'F#:min', 'F#:min',
      'D:maj', 'D:maj', 'D:maj', 'D:maj',
      'A:maj', 'A:maj', 'A:maj', 'A:maj',
      'E:maj', 'E:maj', 'E:maj', 'E:maj',
    ];
    expect(res).toEqual({
      success: true,
      usedDefaults: false,
      parameters: {
        bpm: 140,
        key: { tonic: 'F#', mode: 'minor' },
        style: 'dubstep',
        genre: 'dubstep',
        progression: expectedChords,
      },
      chords: expectedChords,
      genre: 'dubstep',
      effectiveBars: 4,
      effectiveTimeSignature: '4/4',
    });
  });

  it('falls back to bounded defaults when gateway returns non-JSON text', async () => {
    const caller = jest.fn<any>(async () => ({
      success: true,
      data: { text: 'unstructured reply' },
    }));
    const res = await generateContractPromptViaGateway(
      { prompt: 'ambient pad', bars: 2, timeSignature: '3/4' },
      caller,
    );
    const expectedFallback = ['C:min', 'C:min', 'C:min', 'Ab:maj', 'Ab:maj', 'Ab:maj'];
    expect(res).toEqual({
      success: true,
      usedDefaults: true,
      parameters: {
        bpm: 120,
        key: { tonic: 'C', mode: 'minor' },
        style: 'pop',
        genre: null,
        progression: expectedFallback,
      },
      chords: expectedFallback,
      genre: null,
      effectiveBars: 2,
      effectiveTimeSignature: '3/4',
    });
  });

  it('verifies browserElectronApiShim wires contractPrompt.generate & saveProjectAs', () => {
    const shimPath = path.resolve(__dirname, '../browserElectronApiShim.ts');
    const src = fs.readFileSync(shimPath, 'utf8');
    expect(src).toContain('generateContractPromptViaGateway(');
    expect(src).toContain('allowOfflineFallback: true');
    expect(src).toContain('performBrowserSaveProjectAs({');
  });

  it('uses deterministic offline fallback ONLY when allowOfflineFallback=true and errorCategory=no_token', async () => {
    const noTokenCaller = jest.fn<any>(async () => ({
      success: false,
      error: 'Please sign in to use Signals & Sorcery AI features.',
      status: 401,
      errorCategory: 'no_token',
    }));

    const dubstep = await generateContractPromptViaGateway(
      { prompt: 'dark dubstep 140 bpm', allowOfflineFallback: true },
      noTokenCaller,
    );
    expect(dubstep).toMatchObject({
      success: true,
      usedDefaults: true,
      offlineFallback: true,
      genre: 'dubstep',
      effectiveBars: 4,
      effectiveTimeSignature: '4/4',
      parameters: { bpm: 140, key: { tonic: 'C', mode: 'minor' }, genre: 'dubstep' },
    });
    expect(dubstep.chords).toHaveLength(16);

    const waltz = await generateContractPromptViaGateway(
      { prompt: 'ambient waltz 3/4 8 bars in D major', allowOfflineFallback: true },
      noTokenCaller,
    );
    expect(waltz).toMatchObject({
      success: true,
      usedDefaults: true,
      offlineFallback: true,
      genre: 'ambient',
      effectiveBars: 8,
      effectiveTimeSignature: '3/4',
      parameters: { bpm: 78, key: { tonic: 'D', mode: 'major' }, genre: 'ambient' },
    });
    expect(waltz.chords).toHaveLength(24);

    // Non-no_token gateway failures (auth/quota/network) do NOT silently fall back.
    const quotaCaller = jest.fn<any>(async () => ({
      success: false,
      error: 'Daily usage limit reached.',
      status: 429,
      errorCategory: 'quota',
    }));
    const quotaRes = await generateContractPromptViaGateway(
      { prompt: 'dark dubstep 140 bpm', allowOfflineFallback: true },
      quotaCaller,
    );
    expect(quotaRes.success).toBe(false);
    if (!('error' in quotaRes)) throw new Error('Expected a gateway error');
    expect(quotaRes).toMatchObject({ error: 'Daily usage limit reached.', refused: 'LIMIT' });
    for (const errorCategory of ['no_token', 'auth']) {
      expect(await generateContractPromptViaGateway({ prompt: 'slow' }, async () => ({ success: false, error: 'No.', errorCategory }))).toMatchObject({ refused: 'SIGNED_OUT' });
    }
  });
});
