/**
 * S-871 P12: rewrite RELEASE-NOTES-<version>.md from the one preview list (src/shared/preview/preview-limitations.ts).
 * Run: npm run release-notes:write. The guard src/main/__tests__/preview-limitations.test.ts fails when they differ.
 */
import * as fs from 'fs';
import * as path from 'path';
import { PREVIEW_RELEASE_NOTES_FILE, renderPreviewReleaseNotes } from '../src/shared/preview/preview-limitations';

const target = path.join(__dirname, '..', PREVIEW_RELEASE_NOTES_FILE);
fs.writeFileSync(target, renderPreviewReleaseNotes());
console.log(`wrote ${target}`);
