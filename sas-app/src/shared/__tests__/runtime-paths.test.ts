/**
 * @jest-environment node
 *
 * The app writes its discovery files (api.json, mcp.json) where every reader looks: this suite checks the
 * app's three implementations (shared/paths, the bundled `sas` CLI, the goal runner) against every case of
 * `data/runtime-paths.json`. Also the
 * Linux logs folder and the app's XDG folders.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from '@jest/globals';
import { logsDirUnder, runtimeDirUnder, runtimeDirsUnder } from '../paths';
import { runtimeDirsUnder as cliRuntimeDirsUnder } from '../../../cli/door';
import { runtimeDirsUnder as runnerRuntimeDirsUnder } from '../../../errantry-tests-pi/goal-runner/door';
import { appDirsUnder, isInsideSasFolder, userDataDirUnder } from '../../main/services/core-render-cache';
import { diagLogRoot } from '../../main/services/diagnostics/diag-common';

/** The macOS and Linux folders are joined with this system's separator; only their own system uses them. */
const slash = (p: string): string => p.replace(/\\/g, '/');

interface Case { os: NodeJS.Platform; home: string; env: Record<string, string>; runtimeDirs: string[] }

const FILE = path.join(__dirname, 'data', 'runtime-paths.json');
const PINNED_SHA256 = '47b9fef54ebefd1d6c3303a9c4f5131b0516d42c63b6db39f02144db5af09825';

describe('the discovery folder, as the CLI reads it', () => {
  const bytes = fs.readFileSync(FILE);
  const doc = JSON.parse(bytes.toString('utf8')) as { schema: string; cases: Case[] };

  it('holds the vectors the CLI holds (pinned)', () => {
    expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(PINNED_SHA256);
    expect(doc.schema).toBe('sas-runtime-paths/2');
  });

  it.each(doc.cases.map(c => [`${c.os} ${JSON.stringify(c.env)}`, c] as const))('%s', (_name: string, c: Case) => {
    expect(runtimeDirsUnder(c.home, c.os, c.env)).toEqual(c.runtimeDirs);
    expect(runtimeDirUnder(c.home, c.os, c.env)).toBe(c.runtimeDirs[0]);
    expect(cliRuntimeDirsUnder(c.home, c.os, c.env)).toEqual(c.runtimeDirs);
    expect(runnerRuntimeDirsUnder(c.home, c.os, c.env)).toEqual(c.runtimeDirs);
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
