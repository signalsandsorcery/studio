/**
 * Unit tests for App Icon Configuration
 *
 * Ensures the dock icon paths are correctly configured for both
 * development and production builds.
 */

import { existsSync, readFileSync } from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { itWith } = require('../../test/jest/left-out') as { itWith(files: string[], name: string, run: () => void): void };

describe('App Icon Configuration', () => {
  // __dirname is src/main/__tests__, go up 3 levels to project root (sas-app)
  const projectRoot = path.resolve(__dirname, '../../..');
  const buildDir = path.join(projectRoot, 'build');

  describe('icon files exist', () => {
    itWith(['build/icon.icns'], 'should have icon.icns in build directory', () => {
      const iconPath = path.join(buildDir, 'icon.icns');
      expect(existsSync(iconPath)).toBe(true);
    });

    it('should have entitlements.mac.plist in build directory', () => {
      const entitlementsPath = path.join(buildDir, 'entitlements.mac.plist');
      expect(existsSync(entitlementsPath)).toBe(true);
    });
  });

  describe('icon path logic', () => {
    it('should use icon.icns (not electron.icns) for packaged app', () => {
      // This test verifies the logic in src/main/index.ts
      // The packaged path should reference 'icon.icns', not 'electron.icns'
      const mainIndexPath = path.join(projectRoot, 'src/main/index.ts');
      const content = readFileSync(mainIndexPath, 'utf-8');

      // Should NOT reference electron.icns (that's the wrong file)
      expect(content).not.toMatch(/resourcesPath.*electron\.icns/);

      // Should reference icon.icns for packaged builds
      expect(content).toMatch(/resourcesPath.*icon\.icns/);
    });

    it('should use icon.icns for development mode', () => {
      const mainIndexPath = path.join(projectRoot, 'src/main/index.ts');
      const content = readFileSync(mainIndexPath, 'utf-8');

      // Development path should use build/icon.icns
      expect(content).toMatch(/build\/icon\.icns/);
    });

    it('should use exactly 2 levels of ../ for development icon path', () => {
      // This test catches the specific bug where ../../../build/icon.icns was used
      // instead of ../../build/icon.icns
      // The bundle runs from dist/main/, so:
      // - dist/main/ -> dist/ -> project_root/ -> build/
      // = 2 levels of ../ (not 3)
      const mainIndexPath = path.join(projectRoot, 'src/main/index.ts');
      const content = readFileSync(mainIndexPath, 'utf-8');

      // Should use exactly ../../build/icon.icns (2 levels, not 3)
      expect(content).toMatch(/['"]\.\.\/\.\.\/build\/icon\.icns['"]/);

      // Should NOT use 3 levels (which is the bug we're preventing)
      expect(content).not.toMatch(/['"]\.\.\/\.\.\/\.\.\/build\/icon\.icns['"]/);
    });

    it('should set dock icon on macOS before creating window', () => {
      const mainIndexPath = path.join(projectRoot, 'src/main/index.ts');
      const content = readFileSync(mainIndexPath, 'utf-8');

      // Should call app.dock.setIcon (Electron 45 types app.dock as optional, so the call is app.dock?.setIcon)
      expect(content).toMatch(/app\.dock\??\.setIcon/);
    });
  });

  describe('electron-builder config', () => {
    it('should reference correct icon path in package.json build config', () => {
      const packageJsonPath = path.join(projectRoot, 'package.json');
      const packageJsonContent = readFileSync(packageJsonPath, 'utf-8');
      const packageJson = JSON.parse(packageJsonContent);

      // Mac icon should be build/icon.icns
      expect(packageJson.build.mac.icon).toBe('build/icon.icns');
    });

    it('should have buildResources pointing to build directory', () => {
      const packageJsonPath = path.join(projectRoot, 'package.json');
      const packageJsonContent = readFileSync(packageJsonPath, 'utf-8');
      const packageJson = JSON.parse(packageJsonContent);

      expect(packageJson.build.directories.buildResources).toBe('build');
    });
  });
});
