// Parity tests verifying Web (browserContractPrompt.ts) and Electron
// (contract-prompt-service.ts) share identical validation, parsing, and
// chord-expansion behavior via contract-prompt-pure.ts.

import { describe, expect, it } from '@jest/globals';
import {
  genreToStyle,
  parseAndValidateLLMResponse,
  validateBPM,
  validateGenre,
  validateKey,
  validateStyle,
} from '../../../music-engine/services/contract-prompt-service';
import { generateContractPromptViaGateway } from '../browserContractPrompt';

describe('Web <-> Electron contract prompt parity', () => {
  it('produces identical bpm, key, style, and genre for the same LLM JSON payload', async () => {
    const llmJson = JSON.stringify({
      bpm: 140,
      key: { tonic: 'A', mode: 'minor' },
      style: 'dark techno',
      genre: 'dark techno',
      chords: ['Am', 'F', 'C', 'G'],
    });
    const fenced = `\`\`\`json\n${llmJson}\n\`\`\``;

    const electron = parseAndValidateLLMResponse(fenced);
    const web = await generateContractPromptViaGateway(
      { prompt: 'dark techno track', bars: 4, timeSignature: '4/4' },
      async () => ({
        success: true,
        data: { choices: [{ message: { content: fenced } }] },
      }),
    );

    expect(web.success).toBe(true);
    expect(web.parameters?.bpm).toBe(electron.bpm);
    expect(web.parameters?.key).toEqual(electron.key);
    expect(web.parameters?.genre).toBe(electron.genre);
    expect(web.parameters?.style).toBe(genreToStyle(electron.genre));
    expect(web.chords).toHaveLength(16);
    expect(web.chords).toEqual([
      'A:min', 'A:min', 'A:min', 'A:min',
      'F:maj', 'F:maj', 'F:maj', 'F:maj',
      'C:maj', 'C:maj', 'C:maj', 'C:maj',
      'G:maj', 'G:maj', 'G:maj', 'G:maj',
    ]);
  });

  it('clamps out-of-range BPM (60..180) and normalizes null/none genres identically', async () => {
    expect(validateBPM(30)).toBe(60);
    expect(validateBPM(250)).toBe(180);
    expect(validateGenre('null')).toBeNull();
    expect(validateGenre('none')).toBeNull();
    expect(validateKey({ tonic: 'Z', mode: 'minor' })).toBeNull();
    expect(validateStyle('unknown')).toBe('pop');

    const lowRes = await generateContractPromptViaGateway(
      { prompt: 'slow drone', bars: 4, timeSignature: '3/4' },
      async () => ({
        success: true,
        data: {
          text: JSON.stringify({
            bpm: 30,
            key: { tonic: 'D', mode: 'minor' },
            style: 'unknown',
            genre: 'none',
            chords: ['Dm', 'Bb'],
          }),
        },
      }),
    );

    expect(lowRes.success).toBe(true);
    expect(lowRes.parameters?.bpm).toBe(60);
    expect(lowRes.parameters?.genre).toBeNull();
    expect(lowRes.parameters?.style).toBe('pop');
    // Tiled to exact 4 bars * 3 beats/bar = 12 slots (no empty '-')
    expect(lowRes.chords).toHaveLength(12);
    expect(lowRes.chords?.every((c) => c !== '-')).toBe(true);
  });

  it('preserves offline fallback when signed out with allowOfflineFallback=true', async () => {
    const res = await generateContractPromptViaGateway(
      {
        prompt: 'dark dubstep 140 bpm',
        bars: 4,
        timeSignature: '4/4',
        allowOfflineFallback: true,
      },
      async () => ({ success: false, errorCategory: 'no_token', error: 'Not signed in' }),
    );
    expect(res.success).toBe(true);
    expect(res.parameters?.bpm).toBe(140);
    expect(res.chords).toHaveLength(16);
  });
});
