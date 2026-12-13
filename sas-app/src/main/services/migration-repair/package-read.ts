/**
 * S-917: read a `.sasproject` package for the migration repair's dry run, READ ONLY (fs reads, never a write, never
 * a core): `project.json` through the app's own snapshot parser, the MIDI clips (`clips/<id>.json`) on demand.
 * The package's own rule (its README.txt): manifest.json is the only trust; this read is for a report, and every
 * write goes through a core (album-repair.ts), never into these files.
 */

import * as fs from 'fs';
import * as path from 'path';
import { parseCoreSnapshot, type CoreProjectModel } from '../core-document';
import type { RepairInput } from './checks';

export const PACKAGE_SUFFIX = '.sasproject';

/** A package's project as a snapshot-shaped value the app's parser takes (head fields are placeholders). */
export function projectFromPackageJson(raw: unknown): CoreProjectModel {
  const parsed = parseCoreSnapshot({ seq: 0, committed: { generation: 0, lastSeq: 0 }, mode: 'readOnly', readOnly: 'package read', project: raw }, Date.now());
  if (!parsed.ok) throw new Error(`project.json does not read as a core project (${parsed.path}: ${parsed.why})`);
  return parsed.value.project;
}

/** Notes in one clip file's JSON, or null when it is not a clip. */
export function notesInClipJson(raw: unknown): number | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const notes = (raw as { notes?: unknown }).notes;
  return Array.isArray(notes) ? notes.length : null;
}

const CLIP_ID = /^[0-9A-Za-z-]{1,64}$/;

export function readPackageForRepair(dir: string): RepairInput {
  const project = projectFromPackageJson(JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')) as unknown);
  return {
    project,
    notesOf(clipId: string): number | null {
      if (!CLIP_ID.test(clipId)) return null;
      try {
        return notesInClipJson(JSON.parse(fs.readFileSync(path.join(dir, 'clips', `${clipId}.json`), 'utf8')) as unknown);
      } catch {
        return null;
      }
    },
  };
}

/** Every `*.sasproject` folder directly under `albumDir`, sorted by name. */
export function listAlbumPackages(albumDir: string): string[] {
  return fs
    .readdirSync(albumDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name.endsWith(PACKAGE_SUFFIX))
    .map((e) => path.join(albumDir, e.name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export interface PackageLock {
  pid: number | null;
  alive: boolean;
  raw: string;
}

/** The package's `.lock` (held while a core has it open), or null when there is none. */
export function readPackageLock(dir: string, isAlive: (pid: number) => boolean = pidAlive): PackageLock | null {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(dir, '.lock'), 'utf8');
  } catch {
    return null;
  }
  // A core empties the file when it lets go (a released lock); only a lock naming a live process is held.
  if (raw.trim() === '') return null;
  let pid: number | null = null;
  try {
    const v = (JSON.parse(raw) as { pid?: unknown }).pid;
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) pid = v;
  } catch {
    /* an unreadable lock is treated as held */
  }
  return { pid, alive: pid === null ? true : isAlive(pid), raw };
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
