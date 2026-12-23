/**
 * @jest-environment node
 *
 * The app writes its discovery files (api.json, mcp.json) where every reader looks: `data/runtime-paths.json` is held
 * byte for byte by sas-cli (`src/__tests__/data/runtime-paths.json`, checked there against its `runtimeDirsUnder`);
 * this suite compares the two copies byte for byte (so CI, which runs sas-app's jest, enforces the pair) and checks the
 * app's three implementations (shared/paths, the bundled `sas` CLI, the goal runner) against every case. Also the
 * Linux logs folder and the app's XDG folders.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from '@jest/globals';
import { logsDirUnder, runtimeDirUnder, runtimeDirsUnder } from '../paths';
import { runtimeDirsUnder as cliRuntimeDirsUnder } from '../../../cli/door';
import { runtimeDirsUnder as runnerRuntimeDirsUnder } from '../../../errantry-tests-pi/goal-runner/door';
// sas-cli's own copy, so sas-app CI (which runs this suite, not sas-cli's) checks it too.
import { runtimeDirsUnder as sasCliRuntimeDirsUnder } from '../../../../sas-cli/src/config';
import { appDirsUnder, isInsideSasFolder, userDataDirUnder } from '../../main/services/core-render-cache';
import { diagLogRoot } from '../../main/services/diagnostics/diag-common';

/** The macOS and Linux folders are joined with this system's separator; only their own system uses them. */
const slash = (p: string): string => p.replace(/\\/g, '/');

interface Case { os: NodeJS.Platform; home: string; env: Record<string, string>; runtimeDirs: string[] }

const FILE = path.join(__dirname, 'data', 'runtime-paths.json');
const PINNED_SHA256 = '45edeeb841bfd8ae5836a2c07395b681689b53dcf5a410e4f45dccfa42a4f85b';
const CLI_COPY = path.join(__dirname, '..', '..', '..', '..', 'sas-cli', 'src', '__tests__', 'data', 'runtime-paths.json');

describe('the discovery folder, as the CLI reads it', () => {
  const bytes = fs.readFileSync(FILE);
  const doc = JSON.parse(bytes.toString('utf8')) as { schema: string; cases: Case[] };

  it('holds the vectors the CLI holds (pinned on both sides)', () => {
    expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(PINNED_SHA256);
    expect(doc.schema).toBe('sas-runtime-paths/2');
  });

  it('is byte for byte the copy sas-cli tests against', () => {
    expect(fs.readFileSync(CLI_COPY).equals(bytes)).toBe(true);
  });

  it.each(doc.cases.map(c => [`${c.os} ${JSON.stringify(c.env)}`, c] as const))('%s', (_name: string, c: Case) => {
    expect(runtimeDirsUnder(c.home, c.os, c.env)).toEqual(c.runtimeDirs);
    expect(runtimeDirUnder(c.home, c.os, c.env)).toBe(c.runtimeDirs[0]);
    expect(cliRuntimeDirsUnder(c.home, c.os, c.env)).toEqual(c.runtimeDirs);
    expect(runnerRuntimeDirsUnder(c.home, c.os, c.env)).toEqual(c.runtimeDirs);
    expect(sasCliRuntimeDirsUnder(c.home, c.os, c.env)).toEqual(c.runtimeDirs);
  });
});

describe('the Linux XDG folders of the app', () => {
  it('logs are state on Linux, under userData elsewhere', () => {
    expect(logsDirUnder('/home/u', '/home/u/.config/signals-and-sorcery', 'linux', {})).toBe('/home/u/.local/state/signals-and-sorcery/logs');
    expect(logsDirUnder('/home/u', '/ignored', 'linux', { XDG_STATE_HOME: '/x/state' })).toBe('/x/state/signals-and-sorcery/logs');
    expect(logsDirUnder('/home/u', '/ignored', 'linux', { XDG_STATE_HOME: 'rel' })).toBe('/home/u/.local/state/signals-and-sorcery/logs');
    expect(slash(logsDirUnder('/Users/u', '/Users/u/Library/Application Support/signals-and-sorcery', 'darwin', { XDG_STATE_HOME: '/x' })))
      .toBe('/Users/u/Library/Application Support/signals-and-sorcery/logs');
    expect(slash(diagLogRoot('/home/u', 'linux', '/ignored', {}))).toBe('/home/u/.local/state/signals-and-sorcery/logs/Signals & Sorcery');
    expect(slash(diagLogRoot('/Users/u', 'darwin', '/ignored', {}))).toBe('/Users/u/Library/Logs/Signals & Sorcery');
  });

  it('the core never writes any of the four app folders on Linux, nor userData on macOS', () => {
    expect(appDirsUnder('/home/u', 'linux', {})).toEqual([
      '/home/u/.config/signals-and-sorcery', '/home/u/.local/share/signals-and-sorcery',
      '/home/u/.local/state/signals-and-sorcery', '/home/u/.cache/signals-and-sorcery',
    ]);
    for (const p of ['/home/u/.local/state/signals-and-sorcery/logs', '/home/u/.cache/signals-and-sorcery/x', '/x/data/signals-and-sorcery']) {
      expect(isInsideSasFolder(p, '/home/u', 'linux', { XDG_DATA_HOME: '/x/data' })).toBe(true);
    }
    expect(isInsideSasFolder('/home/u/.cache/sas-core/render-cache-core', '/home/u', 'linux', {})).toBe(false);
    expect(isInsideSasFolder('/home/u/.local/state/sas-core', '/home/u', 'linux', {})).toBe(false);
    expect(appDirsUnder('/Users/u', 'darwin', {})).toEqual([userDataDirUnder('/Users/u', 'darwin')]);
  });
});
