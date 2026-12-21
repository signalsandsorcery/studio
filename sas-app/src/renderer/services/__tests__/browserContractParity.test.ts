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
import {
  expandChordsToBeats,
  parseContractJsonObject,
} from '../../../music-engine/services/contract-prompt-pure';
import {
  generateContractPromptViaGateway,
  parseContractPromptOffline,
  toCanonicalChordSymbol,
} from '../browserContractPrompt';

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

  it('guards genreToStyle against prototype keys (constructor, toString, __proto__)', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'valueOf']) {
      expect(genreToStyle(key)).toBeNull();
    }
  });

  it('caps expandChordsToBeats against non-finite and oversized bars/beatsPerBar', () => {
    expect(expandChordsToBeats(['C:maj'], Number.NaN, 4)).toHaveLength(16);
    expect(expandChordsToBeats(['C:maj'], Number.POSITIVE_INFINITY, 4)).toHaveLength(16);
    expect(expandChordsToBeats(['C:maj'], 9999, 4)).toHaveLength(64 * 4);
    expect(expandChordsToBeats(['C:maj'], 4, Number.NaN)).toHaveLength(16);
    expect(expandChordsToBeats(['C:maj'], 4, 999)).toHaveLength(4 * 16);
  });

  it('extracts the first balanced JSON object even with trailing prose braces or escaped quotes', () => {
    const text = 'Here it is: {"bpm":128,"style":"house","note":"a}b\\"c"} (extra: {ignored})';
    expect(parseContractJsonObject(text)).toEqual({
      bpm: 128,
      style: 'house',
      note: 'a}b"c',
    });
    expect(parseContractJsonObject('unclosed {"bpm":128')).toBeNull();
  });

  it('normalizes Unicode sharp/flat accidentals (♯/♭) in chords and prompts', () => {
    expect(toCanonicalChordSymbol('F♯m7')).toBe('F#:min7');
    expect(toCanonicalChordSymbol('B♭maj7')).toBe('Bb:maj7');
    expect(parseContractPromptOffline('pad in B♭ minor').parameters.key).toEqual({
      tonic: 'Bb',
      mode: 'minor',
    });
    expect(parseContractPromptOffline('lead in F♯ major').parameters.key).toEqual({
      tonic: 'F#',
      mode: 'major',
    });
  });
});
