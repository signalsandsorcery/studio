/**
 * The CLI reads the discovery files where the app writes them: `data/runtime-paths.json` is held byte for byte by
 * sas-app (`src/shared/__tests__/data/runtime-paths.json`, checked there against shared/paths `runtimeDirUnder`), and
 * both sides pin its SHA-256, so an edit on one side alone fails that side's tests.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { runtimeDirUnder, runtimeDirsUnder } from '../config';

interface Case { os: NodeJS.Platform; home: string; env: Record<string, string>; runtimeDirs: string[] }

const FILE = path.join(__dirname, 'data', 'runtime-paths.json');
const PINNED_SHA256 = '45edeeb841bfd8ae5836a2c07395b681689b53dcf5a410e4f45dccfa42a4f85b';

describe('the discovery folder, as the app writes it', () => {
  const bytes = fs.readFileSync(FILE);
  const doc = JSON.parse(bytes.toString('utf8')) as { schema: string; cases: Case[] };

  it('holds the vectors the app holds (pinned on both sides)', () => {
    expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(PINNED_SHA256);
    expect(doc.schema).toBe('sas-runtime-paths/2');
  });

  it.each(doc.cases.map(c => [`${c.os} ${JSON.stringify(c.env)}`, c] as const))('%s', (_name: string, c: Case) => {
    expect(runtimeDirsUnder(c.home, c.os, c.env)).toEqual(c.runtimeDirs);
    expect(runtimeDirUnder(c.home, c.os, c.env)).toBe(c.runtimeDirs[0]);
  });
});
