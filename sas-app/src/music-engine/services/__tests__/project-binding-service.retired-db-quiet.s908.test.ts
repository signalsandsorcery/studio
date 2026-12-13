/**
 * S-908 (Steve's dev log 2026-11-25): with the legacy music database retired (D-672) the binding service still opened
 * it at boot and on every "who is bound" read, logging LegacyDatabaseRetiredError / "Database not available for
 * ProjectBindingService" with a stack trace (175 lines in one short run). Once retired, those reads answer what they
 * always answered on failure (null / []) without touching the database, and boot neither opens it nor starts the
 * old engine's project scanner.
 */
import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';

const mockGetDatabase = jest.fn((): never => {
  throw new Error('the retired legacy database must not be opened');
});
jest.mock('electron', () => ({
  app: { getPath: jest.fn((_: string) => '/tmp/sas-test'), on: jest.fn(), once: jest.fn() },
}));
jest.mock('../../../audio-engine/engine-client', () => ({
  ...(jest.requireActual('../../../audio-engine/engine-client') as object),
  getSharedEngine: jest.fn(async () => {
    throw new Error('tests never connect to an engine');
  }),
}));

import { ProjectBindingService } from '../project-binding-service';
import {
  LEGACY_DB_RETIRED,
  LegacyDatabaseRetiredError,
  isLegacyDatabaseRetiredError,
} from '../../legacy-db-retirement';

describe('S-908: ProjectBindingService is quiet once the legacy database is retired', () => {
  let errorSpy: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('the bound-project read answers null without opening the database or logging an error', () => {
    const service = new ProjectBindingService();
    expect(service.resolveBoundProject()).toBeNull();
    expect(service.getCurrentProject()).toBeNull();
    expect(mockGetDatabase).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('S-591C step 3: not retired either, the service has no database read left', () => {
    const service = new ProjectBindingService();
    expect(service.resolveBoundProject()).toBeNull();
    expect(mockGetDatabase).not.toHaveBeenCalled();
  });
});

describe('S-908: isLegacyDatabaseRetiredError', () => {
  it('knows the refusal by class and by code, nothing else', () => {
    expect(isLegacyDatabaseRetiredError(new LegacyDatabaseRetiredError('getDatabase'))).toBe(true);
    expect(isLegacyDatabaseRetiredError({ code: LEGACY_DB_RETIRED })).toBe(true);
    expect(isLegacyDatabaseRetiredError(new Error('Database not available'))).toBe(false);
    expect(isLegacyDatabaseRetiredError(null)).toBe(false);
    expect(isLegacyDatabaseRetiredError('LEGACY_DB_RETIRED')).toBe(false);
  });
});

describe('S-591C step 3: ProjectBindingService is in memory only', () => {
  it('imports nothing of the legacy DB layer (database, its row types, better-sqlite3, the retirement switch)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'project-binding-service.ts'), 'utf8');
    const imports = [...src.matchAll(/^import[^;]*?from\s+'([^']+)'/gms)].map((m) => m[1]);
    expect(imports).toEqual([
      '../../main/services/core-project-state',
      '../../types/typed-event-emitter',
      '../../types/event-types',
    ]);
    expect(src).not.toMatch(/getDatabase|better-sqlite3|\.prepare\(/);
  });

  it('its methods are the in-memory binding only (item 4: the audio-track stubs and setSceneGenre went)', () => {
    expect(Object.getOwnPropertyNames(ProjectBindingService.prototype).sort()).toEqual([
      'constructor',
      'getCurrentProject',
      'releaseForCoreProject',
      'resolveBoundProject',
    ]);
  });
});

