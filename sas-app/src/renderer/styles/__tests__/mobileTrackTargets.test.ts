import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

describe('Mobile TrackRow touch targets (index.css)', () => {
  it('gives every button of a track, not only some, 40 px below 640 px', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../index.css'), 'utf8');
    const start = css.indexOf('@media (max-width: 639px)');
    expect(start).toBeGreaterThan(-1);
    const rule = /\[data-testid="sdk-track-buttons"\] button \{([^}]*)\}/.exec(css.slice(start));
    expect(rule?.[1]).toContain('height: 40px');
    expect(rule?.[1]).toContain('width: 100%');
  });

  it('matches the exact data-testid attributes rendered by TrackRow.tsx', () => {
    const trackRowPath = path.resolve(__dirname, '../../../../../sas-plugin-sdk/src/components/TrackRow.tsx');
    const src = fs.readFileSync(trackRowPath, 'utf8');
    expect(src).toContain('data-testid="sdk-track-buttons"');
    expect(src).toContain('data-testid="sdk-mute-button"');
    expect(src).toContain('data-testid="sdk-solo-button"');
    expect(src).toContain('data-testid="sdk-copy-button"');
    expect(src).toContain('data-testid="sdk-delete-button"');
  });
});
