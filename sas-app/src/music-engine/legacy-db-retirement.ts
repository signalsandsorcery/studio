/**
 * D-670 / D-672 (P2 of the Rust-only cutover): the Rust-only app never reads or writes the retired engine's music
 * database (`<userData>/sas-music-engine.db`). The legacy DB layer itself (database.ts, its migrations and runner) is
 * deleted (D-879); what stays is the refusal its former importers still give: {@link LegacyDatabaseRetiredError}, code
 * {@link LEGACY_DB_RETIRED}, with the same message as before.
 *
 * A tiny module on purpose (no better-sqlite3, no fs): the importers can ask it cheaply.
 */

export const LEGACY_DB_RETIRED = 'LEGACY_DB_RETIRED' as const;

export const LEGACY_DB_RETIRED_MESSAGE =
  'The retired engine\'s music database is not used by this app (D-672): nothing was read or written.';

export class LegacyDatabaseRetiredError extends Error {
  readonly code = LEGACY_DB_RETIRED;
  constructor(operation: string) {
    super(`${LEGACY_DB_RETIRED_MESSAGE} (${operation})`);
    this.name = 'LegacyDatabaseRetiredError';
  }
}

/** S-908: true for the retired-database refusal (by class or by its code, as it may cross a module boundary). */
export function isLegacyDatabaseRetiredError(error: unknown): boolean {
  return error instanceof LegacyDatabaseRetiredError
    || (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === LEGACY_DB_RETIRED);
}
