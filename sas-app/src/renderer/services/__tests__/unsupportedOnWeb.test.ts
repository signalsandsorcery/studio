import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from '@jest/globals';
import { UNSUPPORTED_ON_WEB, isUnsupportedOnWeb, unsupportedOnWeb, unsupportedOnWebResult } from '../unsupportedOnWeb';

describe('unsupportedOnWeb: the one Web refusal', () => {
  it('answers with the code, the feature and words', async () => {
    const r = await unsupportedOnWeb('WAV export')({ sceneId: 's' });
    expect(r).toEqual({
      success: false,
      unsupported: true,
      errorCode: UNSUPPORTED_ON_WEB,
      feature: 'WAV export',
      error: 'WAV export: not available in Web Studio. Use the desktop app.',
    });
    expect(isUnsupportedOnWeb(r)).toBe(true);
    expect(isUnsupportedOnWeb({ success: false, error: 'x' })).toBe(false);
    expect(isUnsupportedOnWeb(null)).toBe(false);
    expect(unsupportedOnWebResult('x').error).toMatch(/\S/);
  });

  it('the shim has no wordless refusal left: every `unsupported: true` carries words', () => {
    for (const file of ['../browserElectronApiShim.ts', '../browserShimFallbacks.ts']) {
      const text = fs.readFileSync(path.resolve(__dirname, file), 'utf8');
      // A refusal object literal that closes right after `unsupported: true` has no `error` and no `message`.
      expect(text.match(/success:\s*false,\s*unsupported:\s*true\s*\}/g) ?? []).toEqual([]);
    }
    const src = fs.readFileSync(path.resolve(__dirname, '../browserElectronApiShim.ts'), 'utf8');
    // The WAV and Ableton exports, the sample-pack download and the plugin-folder calls go through the helper.
    for (const feature of ['WAV export', 'Ableton project export', 'Ableton scene export', 'Sample pack downloads']) {
      expect(src).toContain(`unsupportedOnWeb('${feature}')`);
    }
  });
});
