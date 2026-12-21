import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

describe('Mobile TrackRow touch targets (index.css)', () => {
  it('enforces >=36px mobile touch targets on M / S / Copy / Del below 640px', () => {
    const cssPath = path.resolve(__dirname, '../index.css');
    const css = fs.readFileSync(cssPath, 'utf8');

    const mediaIdx = css.indexOf('@media (max-width: 639px)');
    expect(mediaIdx).toBeGreaterThan(-1);
    const mobileBlock = css.slice(mediaIdx);

    expect(mobileBlock).toContain('[data-testid="sdk-mute-button"]');
    expect(mobileBlock).toContain('[data-testid="sdk-solo-button"]');
    expect(mobileBlock).toContain('[data-testid="sdk-copy-button"]');
    expect(mobileBlock).toContain('[data-testid="sdk-delete-button"]');
    expect(mobileBlock).toContain('min-width: 36px');
    expect(mobileBlock).toContain('min-height: 36px');
  });

  it('matches the exact data-testid attributes rendered by TrackRow.tsx', () => {
    const trackRowPath = path.resolve(__dirname, '../../../../../sas-plugin-sdk/src/components/TrackRow.tsx');
    const src = fs.readFileSync(trackRowPath, 'utf8');
    expect(src).toContain('data-testid="sdk-mute-button"');
    expect(src).toContain('data-testid="sdk-solo-button"');
    expect(src).toContain('data-testid="sdk-copy-button"');
    expect(src).toContain('data-testid="sdk-delete-button"');
  });
});
