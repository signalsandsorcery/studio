import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

describe('PanelMasterStrip mobile (<640px) wrap & FX + clip fix', () => {
  it('PanelMasterStrip.tsx wraps strip row and shrinks fader min-width on <sm while preserving sm: desktop', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../../../../../sas-plugin-sdk/src/components/PanelMasterStrip.tsx'),
      'utf8',
    );
    expect(src).toContain('flex flex-wrap xl:flex-nowrap items-center gap-1.5 sm:gap-2 min-w-0');
    expect(src).toContain('flex-1 min-w-[4.5rem] sm:min-w-[8rem] flex flex-col gap-0.5');
    expect(src).toContain('flex flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-1 px-2 sm:px-1.5 py-1 sm:py-0.5 rounded-sm border w-full sm:w-auto max-w-full min-w-0 xl:shrink-0 sm:whitespace-nowrap');
  });

  it('index.css scopes PanelMasterStrip wrap rules to @media (max-width: 639px)', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../index.css'), 'utf8');
    const mediaIdx = css.indexOf('@media (max-width: 639px)');
    expect(mediaIdx).toBeGreaterThan(-1);
    const mobileBlock = css.slice(mediaIdx);
    expect(mobileBlock).toContain('[data-testid="panel-master-strip"] > div:first-child');
    expect(mobileBlock).toContain('flex-wrap: wrap;');
    expect(mobileBlock).toContain('[data-testid="bus-sidechain"]');
    expect(mobileBlock).toContain('[data-testid="bus-motion"]');
    expect(mobileBlock).toContain('[data-testid="panel-master-strip"] button');
  });
});
