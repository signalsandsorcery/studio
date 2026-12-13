
import { projectBindingService } from '../../music-engine/services/project-binding-service';
import { LegacyDatabaseRetiredError } from '../../music-engine/legacy-db-retirement';

export interface CheckpointRow {
  id: string;
  name: string;
  project_id: string;
  created_at: string;
  created_by: 'cli' | 'mcp' | 'auto-pre-apply' | 'workflow';
  expires_at: string;
  source_plan_id?: string;
  notes?: string;
}

export interface CreateCheckpointOptions {
  /** User/agent-facing label. Unique per project. */
  name: string;
  /** Who triggered this. Drives default TTL. */
  createdBy: CheckpointRow['created_by'];
  /** Optional plan id reference (when called from `apply`). */
  sourcePlanId?: string;
  /** Free-form annotation. */
  notes?: string;
  /** Override the default TTL (24h CLI / 1h MCP). */
  ttlMs?: number;
}

export interface CreateCheckpointResult {
  ok: true;
  checkpoint: CheckpointRow;
}

export interface CheckpointError {
  ok: false;
  error: string;
  code:
    | 'no_project'
    | 'name_collision'
    | 'engine_unreachable'
    | 'snapshot_failed'
    | 'restore_failed'
    | 'not_found';
}

export type CheckpointResult = CreateCheckpointResult | CheckpointError;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Capture a checkpoint of the current project's authoritative state.
 *
 * Atomic: all DB row reads happen inside a single transaction so an
 * in-flight mutation can't tear the snapshot. Engine state is captured
 * post-transaction (the engine state is a separate consistency domain).
 */
export async function createCheckpoint(
  _opts: CreateCheckpointOptions
): Promise<CheckpointResult> {
  const project = projectBindingService.getCurrentProject();
  if (!project) {
    return { ok: false, error: 'No project bound', code: 'no_project' };
  }

  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('checkpoint-service: the music DB rows');
}

/**
 * Restore project state to a named checkpoint. Atomic — DB rows replaced
 * inside a single transaction; engine state reapplied after commit.
 *
 * In-flight renders for this project are cancelled before restore (TODO:
 * wire to RenderService once it's available). Render cache rows are NOT
 * touched; content-hash mismatches naturally evict stale entries on next
 * lookup.
 */
export async function restoreCheckpoint(
  _name: string
): Promise<{ ok: true; checkpoint: CheckpointRow } | CheckpointError> {
  const project = projectBindingService.getCurrentProject();
  if (!project) {
    return { ok: false, error: 'No project bound', code: 'no_project' };
  }

  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('checkpoint-service: the music DB rows');
}

/**
 * List checkpoints for the current project, newest first.
 */
export function listCheckpoints(_opts: { limit?: number } = {}): CheckpointRow[] {
  const project = projectBindingService.getCurrentProject();
  if (!project) return [];
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('checkpoint-service: the music DB rows');
}

/**
 * Drop expired checkpoints. Called on app startup; can also be invoked
 * manually via `sas history prune`.
 *
 * S-392: a checkpoint pinned by a run or a goal (`checkpoint-pins.ts`,
 * `pinnedCheckpointIds(projectId)`) is exempt and counted in `pinned`; a
 * project whose pins cannot be read keeps all its checkpoints this pass.
 */
export function pruneExpired(_opts: { now?: Date } = {}): { removed: number; pinned: number } {
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('checkpoint-service: the music DB rows');
}

/**
 * Drop a single checkpoint by name. Used to release a checkpoint after
 * the user confirms they don't need it.
 */
export function deleteCheckpoint(_name: string): { removed: boolean } {
  const project = projectBindingService.getCurrentProject();
  if (!project) return { removed: false };
  // The rows were the retired music DB's (D-672): its read refused here, and nothing after it ran.
  throw new LegacyDatabaseRetiredError('checkpoint-service: the music DB rows');
}
