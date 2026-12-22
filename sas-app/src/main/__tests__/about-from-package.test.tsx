/**
 * @jest-environment jsdom
 *
 * What the app says about its own version and licence is what package.json says: the Settings line, the
 * `app_preview_limitations` answer and its message. A second copy of either string in the source fails here.
 */
import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import { render, screen } from '@testing-library/react';

const APP_ROOT = path.resolve(__dirname, '../../..');

import { app_preview_limitations } from '../tools/preview-release-tools';
import { PreviewLimitationsSection } from '../../renderer/components/PreviewLimitationsSection';
import { PREVIEW_RELEASE_NOTES_FILE, renderPreviewReleaseNotes } from '../../shared/preview/preview-limitations';

const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')) as { version: string; license: string };

jest.mock('../services/stem-splitter-installer', () => ({ StemSplitterInstallerService: { isIncluded: (): boolean => true } }));

describe('the app\u2019s word on its own version and licence', () => {
  it('is package.json\u2019s, in Settings and in the headless answer', async () => {
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(pkg.license.length).toBeGreaterThan(0);

    render(<PreviewLimitationsSection />);
    expect(screen.getByTestId('preview-version').textContent).toBe(pkg.version);

    const answer = await app_preview_limitations.handler({});
    expect(answer.changes).toMatchObject({ version: pkg.version, licence: pkg.license });
    expect(answer.message).toContain(`The ${pkg.version} preview`);
  });

  it('is written nowhere else: the files that show it hold no version or licence of their own', () => {
    const shown = [
      'src/shared/preview/preview-limitations.ts',
      'src/main/tools/preview-release-tools.ts',
      'src/main/services/package-about.ts',
      'src/renderer/components/PreviewLimitationsSection.tsx',
      'src/main/app-menu.ts',
    ];
    for (const file of shown) {
      const text = fs.readFileSync(path.join(APP_ROOT, file), 'utf8');
      // an SPDX licence id of the app's own (the provenance sentence says "GPL-3.0" in prose, with no suffix)
      expect({ file, licence: text.match(/\bA?GPL-\d\.\d-(only|or-later)\b/g) }).toEqual({ file, licence: null });
      // a version: only the release notes' own, by its name
      const versions = (text.match(/^.*['"`]\d+\.\d+\.\d+['"`].*$/gm) ?? []).filter(line => !line.includes('PREVIEW_NOTES_VERSION'));
      expect({ file, versions }).toEqual({ file, versions: [] });
    }
  });

  it('leaves the release notes as they were written: the file is the list, rendered', () => {
    // When this fails: npm run release-notes:write (the list is the source; never hand-edit the notes)
    expect(fs.readFileSync(path.join(APP_ROOT, PREVIEW_RELEASE_NOTES_FILE), 'utf8')).toBe(renderPreviewReleaseNotes());
  });
});
