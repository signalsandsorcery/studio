/**
 * Scene render config — per-scene mastering chain applied as a destructive
 * post-render pass on top of the legacy engine's rendered WAV.
 *
 * Phase 1 ships with a single user control: `master_gain_db`. The shape is
 * intentionally extensible — additional processors (compressor, EQ, …) slot
 * in as optional sibling fields without a migration, because the value is
 * persisted as a JSON blob in `scene_render_configs.config_json`.
 */

export interface SceneRenderConfigLimiter {
  enabled: boolean;
  /**
   * Brick-wall ceiling in dBFS. Matches the C++ scene renderer's
   * `peakLimitCeilingDb` default (`-0.3`) so post-mastering parity holds.
   */
  ceiling_dbfs: number;
  /**
   * Fraction of the ceiling below which samples pass through unchanged.
   * Mirrors `wav-normalize.ts:SOFT_KNEE_FACTOR` so the audible character
   * matches the transition pipeline's master limiter.
   */
  soft_knee: number;
}

export interface SceneRenderConfig {
  version: 1;
  /**
   * User trim applied before the limiter. Positive values push toward the
   * ceiling; the brick-wall clamp catches overs from an aggressive boost.
   * Range: [SCENE_GAIN_DB_MIN, SCENE_GAIN_DB_MAX].
   */
  master_gain_db: number;
  limiter: SceneRenderConfigLimiter;
}

export const SCENE_GAIN_DB_MIN = -60;
export const SCENE_GAIN_DB_MAX = 6;

export const DEFAULT_SCENE_RENDER_CONFIG: SceneRenderConfig = {
  version: 1,
  master_gain_db: 0,
  limiter: {
    enabled: true,
    ceiling_dbfs: -0.3,
    soft_knee: 0.9,
  },
};

/**
 * Sanity-check a value coming off the wire (renderer / IPC / DB blob).
 * Returns a normalized `SceneRenderConfig` or throws with a precise reason.
 *
 * Defensive: a corrupt row should NOT silently re-render with garbage gain.
 */
export function validateSceneRenderConfig(value: unknown): SceneRenderConfig {
  if (!value || typeof value !== 'object') {
    throw new Error('SceneRenderConfig must be an object');
  }
  const v = value as Partial<SceneRenderConfig>;
  if (v.version !== 1) {
    throw new Error(`SceneRenderConfig.version must be 1, got ${String(v.version)}`);
  }
  if (typeof v.master_gain_db !== 'number' || !Number.isFinite(v.master_gain_db)) {
    throw new Error(
      `SceneRenderConfig.master_gain_db must be a finite number, got ${String(v.master_gain_db)}`,
    );
  }
  if (v.master_gain_db < SCENE_GAIN_DB_MIN || v.master_gain_db > SCENE_GAIN_DB_MAX) {
    throw new Error(
      `SceneRenderConfig.master_gain_db must be in [${SCENE_GAIN_DB_MIN}, ${SCENE_GAIN_DB_MAX}], got ${v.master_gain_db}`,
    );
  }
  const limiter = v.limiter;
  if (!limiter || typeof limiter !== 'object') {
    throw new Error('SceneRenderConfig.limiter must be an object');
  }
  if (typeof limiter.enabled !== 'boolean') {
    throw new Error('SceneRenderConfig.limiter.enabled must be a boolean');
  }
  if (typeof limiter.ceiling_dbfs !== 'number' || !Number.isFinite(limiter.ceiling_dbfs)) {
    throw new Error('SceneRenderConfig.limiter.ceiling_dbfs must be a finite number');
  }
  if (limiter.ceiling_dbfs > 0 || limiter.ceiling_dbfs < -24) {
    throw new Error(
      `SceneRenderConfig.limiter.ceiling_dbfs must be in [-24, 0] dBFS, got ${limiter.ceiling_dbfs}`,
    );
  }
  if (
    typeof limiter.soft_knee !== 'number' ||
    !Number.isFinite(limiter.soft_knee) ||
    limiter.soft_knee <= 0 ||
    limiter.soft_knee > 1
  ) {
    throw new Error(
      `SceneRenderConfig.limiter.soft_knee must be in (0, 1], got ${limiter.soft_knee}`,
    );
  }
  return {
    version: 1,
    master_gain_db: v.master_gain_db,
    limiter: {
      enabled: limiter.enabled,
      ceiling_dbfs: limiter.ceiling_dbfs,
      soft_knee: limiter.soft_knee,
    },
  };
}

/**
 * Parse a JSON string from the DB. Returns the default config if the row
 * is null/empty so callers don't have to special-case absence.
 */
export function parseSceneRenderConfigJson(json: string | null | undefined): SceneRenderConfig {
  if (!json) return { ...DEFAULT_SCENE_RENDER_CONFIG };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(
      `SceneRenderConfig JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateSceneRenderConfig(parsed);
}
