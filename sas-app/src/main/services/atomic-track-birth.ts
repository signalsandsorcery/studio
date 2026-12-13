
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

/** True unless the kill switch (SAS_ATOMIC_TRACK_CREATE=0) is thrown. */
export function atomicBirthEnabled(): boolean {
  return process.env.SAS_ATOMIC_TRACK_CREATE !== '0';
}

export type TrackBirthErrorCode =
  | 'NO_PROJECT'
  | 'DUPLICATE_TRACK_NAME'
  | 'DB_WRITE_FAILED';

/**
 * Typed saga failure raised BEFORE any engine side effect. Failures from the
 * caller's own `acquireEngineTrack` step are rethrown untranslated (the
 * caller owns their meaning); by the time they propagate the 'creating' row
 * has already been compensated away.
 */
export class TrackBirthError extends Error {
  readonly code: TrackBirthErrorCode;
  constructor(code: TrackBirthErrorCode, message: string) {
    super(message);
    this.name = 'TrackBirthError';
    this.code = code;
  }
}

export interface TrackBirthSpec {
  /** Captured ONCE by the caller — the saga never re-reads the (flappable) binding. */
  projectId: string;
  name: string;
  /** DB scene UUID (nullable — ROOT-level tracks are legal for some callers). */
  dbSceneId: string | null;
  role?: string | null;
  pluginId?: string | null;
  contentType?: string | null;
  prompt?: string;
  /** Explicit display-order slot; MAX+1 within the scene when omitted. */
  trackIndex?: number;
  requiresRuntime?: boolean;
  /**
   * Produce an engine track ALREADY stamped with `dbTrackId` (pass it as
   * `appTrackId` to engine.createTrack, or setTrackAppId a pooled track
   * before returning). Throwing here triggers compensation (row delete).
   */
  acquireEngineTrack: (dbTrackId: string) => Promise<string>;
  /**
   * Optional post-acquire configuration (loadSynth, rename, …). Failures are
   * WARN-ONLY — a silent-but-identified track is recoverable; matching the
   * legacy loadSynth semantics keeps a Surge scan hiccup from failing the
   * whole creation.
   */
  configure?: (engineTrackId: string, dbTrackId: string) => Promise<void>;
}

export interface TrackBirthResult {
  dbTrackId: string;
  engineTrackId: string;
  trackIndex: number | null;
}

/**
 * Run the birth saga. Returns only when the track exists in BOTH systems (or
 * the finalize is pending repair — see step 4). Throws `TrackBirthError`
 * before any engine side effect, or rethrows the caller's acquire error after
 * compensating the row away.
 */
export async function birthTrack(spec: TrackBirthSpec): Promise<TrackBirthResult> {
  if (!spec.projectId) {
    throw new TrackBirthError(
      'NO_PROJECT',
      'Track creation refused: no project id. Creating an engine track without a bound ' +
        'project would produce an unidentifiable (ghost) track.'
    );
  }

  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('atomic-track-birth: the music DB rows');
}
