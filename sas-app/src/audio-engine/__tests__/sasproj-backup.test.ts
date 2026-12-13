/**
 * Generational .sasproj backup rotation (see src/audio-engine/sasproj-backup.ts).
 * Guards the riff-daddy post-mortem fix: a save must first preserve the file
 * it overwrites, throttled so save storms can't flush the history window.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  backupDirFor,
  rotateProjectBackup,
  SASPROJ_BACKUP_DIRNAME,
} from '../sasproj-backup';

describe('sasproj-backup', () => {
  let tmpDir: string;
  let projectPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sasproj-backup-'));
    projectPath = path.join(tmpDir, 'riff-daddy.sasproj');
    fs.writeFileSync(projectPath, 'project-v1');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function listBackups(): string[] {
    const dir = backupDirFor(projectPath);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith('.bak'));
  }

  it('places backups in a hidden sibling dir keyed by project basename', () => {
    expect(backupDirFor(projectPath)).toBe(
      path.join(tmpDir, SASPROJ_BACKUP_DIRNAME, 'riff-daddy')
    );
  });

  it('writes a backup with the current file content', () => {
    const result = rotateProjectBackup(projectPath);

    expect(result.ok).toBe(true);
    expect(result.backupPath).toBeDefined();
    expect(fs.readFileSync(result.backupPath as string, 'utf-8')).toBe('project-v1');
    expect(listBackups()).toHaveLength(1);
  });

  it('skips cleanly when the project file does not exist yet (first save)', () => {
    const result = rotateProjectBackup(path.join(tmpDir, 'brand-new.sasproj'));

    expect(result).toEqual({ ok: true, skipped: 'missing-source' });
  });

  it('throttles: a second backup within minSpacingMs is skipped', () => {
    const first = rotateProjectBackup(projectPath, { minSpacingMs: 60_000 });
    expect(first.backupPath).toBeDefined();

    fs.writeFileSync(projectPath, 'project-v2');
    const second = rotateProjectBackup(projectPath, { minSpacingMs: 60_000 });

    expect(second).toEqual({ ok: true, skipped: 'too-soon' });
    expect(listBackups()).toHaveLength(1);
  });

  it('takes a new generation once the spacing window has passed', () => {
    const first = rotateProjectBackup(projectPath, { minSpacingMs: 60_000 });
    expect(first.backupPath).toBeDefined();

    // Age the existing backup past the window instead of sleeping.
    const aged = new Date(Date.now() - 120_000);
    fs.utimesSync(first.backupPath as string, aged, aged);

    fs.writeFileSync(projectPath, 'project-v2');
    const second = rotateProjectBackup(projectPath, { minSpacingMs: 60_000 });

    expect(second.backupPath).toBeDefined();
    expect(listBackups()).toHaveLength(2);
    expect(fs.readFileSync(second.backupPath as string, 'utf-8')).toBe('project-v2');
  });

  it('prunes the oldest generations beyond maxGenerations', () => {
    const base = Date.now();
    const backupPaths: string[] = [];
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(projectPath, `project-v${i}`);
      // Distinct injected clocks give each generation a unique, ordered stamp
      // even though the copies are written within the same real millisecond.
      const result = rotateProjectBackup(projectPath, {
        minSpacingMs: 0,
        maxGenerations: 3,
        now: base + i * 60_000,
      });
      expect(result.backupPath).toBeDefined();
      backupPaths.push(result.backupPath as string);
    }

    const remaining = listBackups();
    expect(remaining).toHaveLength(3);
    // The three newest survive; the two oldest are pruned.
    expect(remaining).toContain(path.basename(backupPaths[4]));
    expect(remaining).toContain(path.basename(backupPaths[3]));
    expect(remaining).toContain(path.basename(backupPaths[2]));
  });

  it('reports failure without throwing when the source is unreadable', () => {
    // A directory at the project path makes copyFileSync fail.
    const dirAsProject = path.join(tmpDir, 'weird.sasproj');
    fs.mkdirSync(dirAsProject);

    const result = rotateProjectBackup(dirAsProject);

    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
  });
});
