import { describe, it, expect } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

describe('Mobile (<640px) Scene bar + Contract bar + MasterStrip tap targets & wrap audit', () => {
  it('VerticalSceneNavigator uses >=36px mobile targets on duplicate, delete, and add buttons', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../VerticalSceneNavigator.tsx'),
      'utf8',
    );
    expect(src).toContain('min-w-[36px] min-h-[36px] sm:min-w-0 sm:min-h-0');
    expect(src).toContain('scene-picker-add-btn min-h-[36px] sm:min-h-0');
  });

  it('LoopWorkstation Contract bar uses >=36px Send button and flex-wrap bars selector on <sm', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../LoopWorkstation.tsx'),
      'utf8',
    );
    expect(src).toContain('min-h-[36px] min-w-[44px] sm:min-h-0 sm:min-w-0');
    expect(src).toContain('flex-wrap sm:flex-nowrap items-center gap-1.5 sm:gap-2 p-2 bg-sas-panel-alt rounded-sm border border-sas-border min-w-0');
  });

  it('MasterStrip FX toggle preserves >=36px mobile touch target', () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, '../MasterStrip.tsx'),
      'utf8',
    );
    expect(src).toContain('min-h-[36px] min-w-[36px] sm:min-h-0 sm:min-w-0');
  });
});
