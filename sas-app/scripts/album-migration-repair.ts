/**
 * S-917: the album-wide migration repair, headless (D-499). One command over every `*.sasproject` in a folder.
 *
 *   npx ts-node --transpile-only -P tsconfig.scripts.json scripts/album-migration-repair.ts <albumDir>
 *       [--apply] [--checks loops-owner,loops-bus] [--songs brostep,yapyap] [--json <out.json>]
 *       [--core <sas-core>] [--work <dir>] [--tmp <short dir>]
 *
 * Without --apply it is a dry run: it reads each package read-only and lists every change and finding per song.
 * With --apply each package that has changes is opened in a private core (no plugin host, dummy device, an OS port),
 * changed in ONE intent (one undo step), saved, re-checked and closed. A package open in a running app is skipped.
 * Close Signals & Sorcery before applying to a folder it has open. The core defaults to the staged
 * resources/sas-core/<arch>/sas-core.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { formatAlbumRepair, runAlbumRepair } from '../src/main/services/migration-repair/album-repair';
import { openLabCore } from './lib/migration-repair-lab-core';

interface Args {
  albumDir: string;
  apply: boolean;
  checks?: string[];
  songs?: string[];
  json?: string;
  core: string;
  work: string;
  tmp: string;
}

function parse(argv: string[]): Args {
  const list = (v: string | undefined): string[] => (v ?? '').split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  let albumDir = '';
  const a: Partial<Args> = { apply: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i] as string;
    const v = (): string => {
      const x = argv[++i];
      if (x === undefined) throw new Error(`${k} needs a value`);
      return x;
    };
    if (k === '--apply') a.apply = true;
    else if (k === '--checks') a.checks = list(v());
    else if (k === '--songs') a.songs = list(v());
    else if (k === '--json') a.json = v();
    else if (k === '--core') a.core = v();
    else if (k === '--work') a.work = v();
    else if (k === '--tmp') a.tmp = v();
    else if (k.startsWith('--')) throw new Error(`unknown option ${k}`);
    else albumDir = k;
  }
  if (!albumDir) throw new Error('usage: album-migration-repair.ts <albumDir> [--apply] [--checks a,b] [--songs x,y] [--json out.json] [--core bin] [--work dir] [--tmp dir]');
  const stamp = `${process.pid}-${Date.now()}`;
  return {
    albumDir: path.resolve(albumDir),
    apply: a.apply === true,
    ...(a.checks ? { checks: a.checks } : {}),
    ...(a.songs ? { songs: a.songs } : {}),
    ...(a.json ? { json: path.resolve(a.json) } : {}),
    core: path.resolve(a.core ?? path.join(__dirname, '..', 'resources', 'sas-core', process.arch, 'sas-core')),
    work: path.resolve(a.work ?? path.join(os.tmpdir(), `sas-migration-repair-${stamp}`)),
    tmp: path.resolve(a.tmp ?? fs.mkdtempSync(path.join(os.tmpdir(), 'smr-'))),
  };
}

async function main(): Promise<void> {
  const args = parse(process.argv.slice(2));
  if (!fs.statSync(args.albumDir).isDirectory()) throw new Error(`${args.albumDir} is not a folder`);
  if (args.apply && !fs.existsSync(args.core)) throw new Error(`no core at ${args.core} (pass --core)`);
  let n = 0;
  const reports = await runAlbumRepair(
    { albumDir: args.albumDir, apply: args.apply, ...(args.checks ? { checks: args.checks } : {}), ...(args.songs ? { songs: args.songs } : {}) },
    {
      openCore: (dir: string) => openLabCore(dir, { coreBin: args.core, workDir: path.join(args.work, `core-${++n}`), tmpDir: args.tmp }),
      log: (line: string) => process.stderr.write(`${line}\n`),
    }
  );
  process.stdout.write(`${formatAlbumRepair(reports, args.apply)}\n`);
  if (args.json) fs.writeFileSync(args.json, JSON.stringify(reports, null, 2));
  if (reports.some((r) => r.status === 'failed')) process.exitCode = 1;
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 2;
});
