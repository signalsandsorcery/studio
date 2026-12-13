/**
 * @jest-environment node
 *
 * P2 of the Rust-only cutover (D-672) and D-879: the legacy music-DB layer (database.ts, db-close-gate, the migrations
 * and their runner) is deleted, so nothing in the app can open, create, migrate, back up or restore the retired
 * engine's database. What stays is the refusal its former importers give: LegacyDatabaseRetiredError with the
 * LEGACY_DB_RETIRED code and its message, unchanged.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  isLegacyDatabaseRetiredError,
  LEGACY_DB_RETIRED,
  LEGACY_DB_RETIRED_MESSAGE,
  LegacyDatabaseRetiredError,
} from '../legacy-db-retirement';

describe('the retired-database refusal (kept after the layer is deleted)', () => {
  it('keeps its code, name and message', () => {
    const e = new LegacyDatabaseRetiredError('scene bars: s1');
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('LEGACY_DB_RETIRED');
    expect(LEGACY_DB_RETIRED).toBe('LEGACY_DB_RETIRED');
    expect(e.name).toBe('LegacyDatabaseRetiredError');
    expect(LEGACY_DB_RETIRED_MESSAGE).toBe('The retired engine\'s music database is not used by this app (D-672): nothing was read or written.');
    expect(e.message).toBe(`${LEGACY_DB_RETIRED_MESSAGE} (scene bars: s1)`);
  });

  it('is recognised by class or by code (across a module boundary), and nothing else is', () => {
    expect(isLegacyDatabaseRetiredError(new LegacyDatabaseRetiredError('x'))).toBe(true);
    expect(isLegacyDatabaseRetiredError({ code: LEGACY_DB_RETIRED })).toBe(true);
    expect(isLegacyDatabaseRetiredError(new Error('x'))).toBe(false);
    expect(isLegacyDatabaseRetiredError(null)).toBe(false);
  });
});

describe('startup wiring', () => {
  it('index.ts opens no legacy DB and wires none of the DB-only startup sweeps (S-591C, D-879)', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../main/index.ts'), 'utf8');
    for (const sweep of ['runStemCacheEvictionAtStartup', 'runVocalRenderSweepAtStartup', 'runResampledCacheSweepAtStartup', 'runAudioTextureSweepAtStartup', 'runRenderCacheSweepAtStartup']) {
      expect(src).not.toContain(sweep);
    }
    // Nothing at boot reaches for the deleted layer.
    expect(src).not.toMatch(/getDatabase\(\)|initializeDatabase|music-engine\/database|migration-runner/);
    expect(src).not.toContain('initializeMusicEngineIPC');
  });

  it('the legacy DB layer is gone from the tree', () => {
    const me = path.join(__dirname, '..');
    for (const gone of ['database.ts', 'db-close-gate.ts', 'migrations', 'plugin-state-shadow']) {
      expect(fs.existsSync(path.join(me, gone))).toBe(false);
    }
  });
});
