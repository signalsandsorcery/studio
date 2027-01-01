/**
 * S-487 (L5 slice S4, doc 12 §2.4, §4, §8): a core write refusal as the tool envelope agents already read.
 *
 * Every typed code maps to one remediation category, so an agent branches on the category, never on the core's
 * message. The core's code is kept in `changes.coreErrorCode` (and its details in `changes.coreDetails`).
 *
 *   SEQ_CONFLICT        → concurrent_mutation_rejected (retryable: re-read, then retry)
 *   READ_ONLY           → error `read_only_project`, not retryable
 *   MODEL_LIMIT_EXCEEDED→ unsupported_value (`details.kind`: meta | data | notes …; `streamsPerScene` →
 *                         error `streams_per_scene_exceeded`, the per-scene stream cap's words, S-614; `goalsBytes` →
 *                         NOT retryable: the goal ledger's words, retry only once a compaction succeeded, S-675;
 *                         `altGroups` → error `alt_groups_per_scene_exceeded`, the 32-groups-a-scene cap's words,
 *                         S-674 part A: a group, a move or a duplicate of a grouped track that would put a 33rd group
 *                         in a scene)
 *   NOT_FOUND           → track_not_found / scene_not_found (by what the tool targeted); a NOT_FOUND whose
 *                         `details.kind` names something else (a note: the remove list was stale) is
 *                         concurrent_mutation_rejected, retryable after a re-read (red team S5)
 *   UNCERTAIN           → like RPC_TIMEOUT: the link dropped after send, the write may have applied (red team S3)
 *   PROJECT_CLOSING     → error `project_closing`, NOT retryable: the next project may be open (red team S10)
 *   SCENE_IN_USE / TRACK_IN_USE → clarification_needed (the arrangement uses it)
 *   NOTHING_TO_UNDO / NOTHING_TO_REDO → error `nothing_to_undo` / `nothing_to_redo`
 *   WRITER_BUSY / ENGINE_BUSY → concurrent_mutation_rejected, retryable (`details.reason: audioClassifying` →
 *                         error `audio_still_loading`: an audio file is still being read; retry in a moment, S-600;
 *                         `details.why: handoff` → error `playback_handoff`, S-675)
 *   RPC_TIMEOUT         → engine_unreachable, NOT retryable: the write may have applied (verify first)
 *   METHOD_NOT_FOUND    → engine_feature_unavailable
 *   BLOB_MISSING / PERSIST_MISMATCH / REPLY_TOO_LARGE / REQUEST_TOO_LARGE / DATA_CONFLICT / INVALID_PARAMS / ID_IN_USE →
 *                         validation_failed
 *   S-504 (D31):
 *   COPY_TOO_LARGE      → unsupported_value `copy_too_large`, NOT retryable (nothing was copied; the words say why)
 *   COPY_TIMEOUT        → engine_unreachable `copy_timeout`, NOT retryable as the same work (nothing was copied)
 *   BATCH_OUTCOME_UNKNOWN / BATCH_ID_EXPIRED / BATCH_ID_REUSED → engine_unreachable `write_fate_unknown`, NOT
 *                         retryable: the project was re-read; check it before re-running (r2 N1)
 *   BATCH_CONFIRMING / BATCH_IN_FLIGHT → engine_unreachable `change_being_confirmed`, NOT retryable (r2 B2): re-read
 *                         later, never repeat the change
 *   r4 (N-a): any of these with `details.behind` (the write waited behind an earlier one; NOTHING of this call was
 *                         sent) → `earlier_change_pending`, NOT retryable: look again, then make the change if still intended
 *   EARLIER_CHANGE_LANDED → concurrent_mutation_rejected `earlier_change_landed`, NOT retryable (r4 S-A): re-read first
 */

import type { OperationResult } from '../../../shared/types/tool-registry.types';
import type { RemediationCategory } from '../../../shared/types/tool-result';
import { mkRemediation } from '../../services/next-steps-engine';
import { streamsPerSceneMessage, type CoreWriteFailure, PLUGIN_STILL_BUSY_MESSAGE } from '../../services/core-intents';
import { isHandoffBusyDetails, startWait } from '../../../audio-engine/engine-busy';
import { DATABASE_FILE_REFUSED, DATABASE_FILE_REFUSED_FIX } from '../../services/database-file-refused';
import { recordingRefusalMessage } from '../../services/store-recording-lab';

export const UNSUPPORTED_IN_CORE_PROJECT = 'unsupported_in_core_project';
export const READ_ONLY_PROJECT = 'read_only_project';

export type CoreTargetKind = 'track' | 'scene' | 'clip' | 'project';

interface Mapped {
  category: RemediationCategory;
  error: string;
  fix: string;
  retryable: boolean;
}

function detailsOf(f: CoreWriteFailure): Record<string, unknown> {
  return typeof f.details === 'object' && f.details !== null && !Array.isArray(f.details) ? (f.details as Record<string, unknown>) : {};
}

function mapCode(f: CoreWriteFailure, target: CoreTargetKind): Mapped {
  const d = detailsOf(f);
  if (d.behind === true && (f.errorCode === 'BATCH_CONFIRMING' || f.errorCode === 'BATCH_OUTCOME_UNKNOWN')) {
    return {
      category: 'engine_unreachable',
      error: 'earlier_change_pending',
      fix: 'Nothing of this call was sent: an earlier change was still being settled. Re-read the project, then make this change if it is still intended.',
      retryable: false,
    };
  }
  switch (f.errorCode) {
    // S-747 (core S-743): a database file where audio is expected: the same file is refused on any retry
    case DATABASE_FILE_REFUSED:
      return { category: 'validation_failed', error: 'database_file_refused', fix: DATABASE_FILE_REFUSED_FIX, retryable: false };
    case 'EARLIER_CHANGE_LANDED':
      return {
        category: 'concurrent_mutation_rejected',
        error: 'earlier_change_landed',
        fix: 'Nothing of this call was sent: an earlier change just landed. Re-read the project, then make this change only if it is still intended.',
        retryable: false,
      };
    case 'SEQ_CONFLICT':
    case 'SEQ_MISMATCH':
      return {
        category: 'concurrent_mutation_rejected',
        error: 'concurrent_mutation_rejected',
        fix: `The project changed since you read it${typeof d.seq === 'number' ? ` (it is at seq ${d.seq} now)` : ''}: re-read it, then retry.`,
        retryable: true,
      };
    case 'READ_ONLY':
      return {
        category: 'unsupported_value',
        error: READ_ONLY_PROJECT,
        fix: 'The project is open read-only; nothing can be changed. Save a copy elsewhere to edit it.',
        retryable: false,
      };
    case 'MODEL_LIMIT_EXCEEDED':
      // S-614 (S-610): the per-scene stream cap: the same words the UI shows (core-intents.ts).
      if (d.kind === 'streamsPerScene') {
        return { category: 'unsupported_value', error: 'streams_per_scene_exceeded', fix: streamsPerSceneMessage(d), retryable: false };
      }
      // S-675 (core goals.rs, S-652 D28): the goal ledger's byte cap. The refusal schedules the app's compaction (a
      // snapshot, then goals.compact; core-goal-ledger.ts), but the core's cap applies to the snapshot's append too
      // (red team), so at the cap that compaction can fail: NOT retryable as such, only once a compaction succeeded.
      // The S-652 envelope (`model_limit_exceeded`, unsupported_value) is kept.
      if (d.kind === 'goalsBytes') {
        return {
          category: 'unsupported_value',
          error: 'model_limit_exceeded',
          fix: "The project's goal ledger is full, so nothing was written. The app tries to compact it; the same call works only once a compaction has succeeded. Do not retry in a loop: tell the user the goal ledger is full.",
          retryable: false,
        };
      }
      // S-674 part A (core apply.rs alt_room): at most 32 alternatives groups a scene, on a group, a move or a duplicate
      if (d.kind === 'altGroups') {
        const limit = typeof d.limit === 'number' ? d.limit : 32;
        return {
          category: 'unsupported_value',
          error: 'alt_groups_per_scene_exceeded',
          fix: `A scene holds at most ${limit} alternatives groups, and this would add one more. Ungroup some tracks there (track_alternatives action=ungroup), or move or copy the track into another scene.`,
          retryable: false,
        };
      }
      return {
        category: 'unsupported_value',
        error: 'model_limit_exceeded',
        fix: `The project's ${typeof d.kind === 'string' ? d.kind : 'size'} limit is reached; make it smaller and retry.`,
        retryable: false,
      };
    case 'NOT_FOUND':
      // Re-read NS1: only the remove-by-value kinds (`note`, `onset`; `crates/model/src/error.rs` NotFoundValue) mean
      // the call read a stale document. Every entity kind (`strip`, `track`, `scene`, `bus`, `clip`, `slot`) means the
      // target is gone: the target's not-found, never "retry".
      if (d.kind === 'note' || d.kind === 'onset') {
        return {
          category: 'concurrent_mutation_rejected',
          error: 'concurrent_mutation_rejected',
          fix: `The project changed under this call (a ${d.kind} it named is gone): re-read it, then retry.`,
          retryable: true,
        };
      }
      return {
        category: target === 'scene' || d.kind === 'scene' ? 'scene_not_found' : 'track_not_found',
        error: `${d.kind === 'scene' ? 'scene' : target}_not_found`,
        fix: `Re-read the project (sas_inspect_project): the ${target} is not in the document.`,
        retryable: false,
      };
    case 'SCENE_IN_USE':
    case 'TRACK_IN_USE':
      return {
        category: 'clarification_needed',
        error: f.errorCode === 'SCENE_IN_USE' ? 'scene_in_use' : 'track_in_use',
        fix: `The arrangement uses this ${f.errorCode === 'SCENE_IN_USE' ? 'scene' : 'track'}. Ask whether to remove it from the arrangement first.`,
        retryable: false,
      };
    case 'NOTHING_TO_UNDO':
      return { category: 'unsupported_value', error: 'nothing_to_undo', fix: 'There is nothing left to undo.', retryable: false };
    case 'NOTHING_TO_REDO':
      return { category: 'unsupported_value', error: 'nothing_to_redo', fix: 'There is nothing to redo.', retryable: false };
    case 'WRITER_BUSY':
    case 'ENGINE_BUSY':
      // S-600: an audio file the core just received is still being read (stream_cap.rs): nothing applied, retry soon
      if (d.reason === 'audioClassifying') {
        return { category: 'concurrent_mutation_rejected', error: 'audio_still_loading', fix: 'The audio is still loading: wait a moment, then retry the same call.', retryable: true };
      }
      // S-675 (core S-672 / S-673, KI-75): a playback handoff between the arrangement and the scenes was under way.
      if (isHandoffBusyDetails(d)) {
        return { category: 'concurrent_mutation_rejected', error: 'playback_handoff', fix: 'Playback was being handed between the arrangement and the scenes: wait a moment (about 2 seconds), then retry the same call.', retryable: true };
      }
      {
        const wait = startWait({ ok: false, errorCode: 'ENGINE_BUSY', details: d });
        if (wait) return { category: 'concurrent_mutation_rejected', error: wait.why === 'soundsLoading' ? 'sounds_still_loading' : 'engine_not_ready', fix: `${wait.reason} Wait a moment, then retry the same call.`, retryable: true };
      }
      return { category: 'concurrent_mutation_rejected', error: 'engine_busy', fix: 'The engine is busy; retry the same call.', retryable: true };
    case 'PROJECT_CHANGED_WHILE_WAITING':
      return { category: 'no_project_bound', error: 'PROJECT_CHANGED_WHILE_WAITING', fix: f.error, retryable: false };
    case 'PROJECT_CLOSING':
      // Re-read N5: a category that does not read "retry" (the next project may be open by the time an agent would).
      return { category: 'no_project_bound', error: 'project_closing', fix: f.error, retryable: false };
    case 'UNCERTAIN':
    case 'RPC_TIMEOUT':
      return {
        category: 'engine_unreachable',
        error: f.errorCode === 'UNCERTAIN' ? 'write_fate_unknown' : 'rpc_timeout',
        fix: 'The engine did not confirm the change; it may have applied. Re-read the project before retrying.',
        retryable: false,
      };
    case 'COPY_TOO_LARGE':
      return { category: 'unsupported_value', error: 'copy_too_large', fix: f.error, retryable: false };
    case 'COPY_TIMEOUT':
      return {
        category: 'engine_unreachable',
        error: 'copy_timeout',
        fix: 'Nothing was copied: the engine could not finish the copy in time. Copy fewer tracks at a time.',
        retryable: false,
      };
    case 'BATCH_OUTCOME_UNKNOWN':
    case 'BATCH_ID_EXPIRED':
    case 'BATCH_ID_REUSED':
      return {
        category: 'engine_unreachable',
        error: 'write_fate_unknown',
        fix: 'The project was re-read. Check whether the change is there before making it again.',
        retryable: false,
      };
    case 'BATCH_CONFIRMING':
    case 'BATCH_IN_FLIGHT':
      return {
        category: 'engine_unreachable',
        error: 'change_being_confirmed',
        fix: 'Do not repeat the change. Re-read the project in a moment to see whether it landed, then decide.',
        retryable: false,
      };
    case 'METHOD_NOT_FOUND':
      return {
        category: 'engine_feature_unavailable',
        error: 'engine_feature_unavailable',
        fix: 'This engine build does not serve that write yet.',
        retryable: false,
      };
    case 'NO_PROJECT':
      return { category: 'no_project_bound', error: 'no_project_bound', fix: 'Open a project first.', retryable: false };
    case 'BLOB_MISSING':
      return { category: 'validation_failed', error: 'blob_missing', fix: 'Put the value again (its stored copy expired), then retry.', retryable: false };
    case 'ENGINE_ERROR':
    case 'REPLY_SHAPE':
      // Re-read NS5: the engine is gone, not connected, restarting, or answered something the app cannot read.
      return {
        category: 'engine_unreachable',
        error: 'engine_unreachable',
        fix: 'The engine did not answer; check it is running, then re-read the project before retrying.',
        retryable: false,
      };
    default:
      return {
        category: f.retryable ? 'concurrent_mutation_rejected' : 'validation_failed',
        error: f.errorCode.toLowerCase(),
        fix: f.retryable ? 'Retry the same call.' : 'Check the values against the tool description and retry.',
        retryable: f.retryable,
      };
  }
}

/** A failed core write as a failed tool result. */
export function coreFailureResult(action: string, f: CoreWriteFailure, target: CoreTargetKind = 'project'): OperationResult {
  const m = mapCode(f, target);
  return {
    success: false,
    action,
    // These words are for the musician as they are: the page shows them.
    message: f.error === PLUGIN_STILL_BUSY_MESSAGE ? f.error : `'${action}' refused by the project: ${f.error}`,
    error: m.error,
    changes: { coreErrorCode: f.errorCode, ...(f.details !== undefined ? { coreDetails: f.details } : {}) },
    remediation: mkRemediation(m.category, { reason: f.error, fix: m.fix, retryable: m.retryable }),
  };
}

/** The registry's refusal of a tool that does not run on core projects (doc 12 §4 Execution). */
export function unsupportedInCoreResult(action: string, why: string): OperationResult {
  return {
    success: false,
    action,
    message: `'${action}' is not available on core projects: ${why}`,
    error: UNSUPPORTED_IN_CORE_PROJECT,
    remediation: mkRemediation('engine_feature_unavailable', {
      reason: `'${action}' is not available on projects made with the new engine (${why}).`,
      fix: 'Tell the user this is not available on this project yet; do not retry.',
      retryable: false,
    }),
  };
}

/**
 * S-871 P12 (D-714, D-499): the refusal of a recording tool in the 6.0.0 preview, the same on every surface (HTTP,
 * MCP, chat, the CLIs) and whether or not a project is open: the typed code `unsupported_in_core_project`, the
 * preview's words in `message`, and `changes.previewLimitation` naming the item of the preview list.
 */
export function recordingPreviewRefusal(action: string): OperationResult {
  // D-878: the words follow the switch (Windows, opted out, or a control still off while recording is on)
  const message = recordingRefusalMessage(action);
  return {
    success: false,
    action,
    message,
    error: UNSUPPORTED_IN_CORE_PROJECT,
    changes: { previewLimitation: 'recording' },
    remediation: mkRemediation('engine_feature_unavailable', {
      reason: `'${action}' is not available: ${message}`,
      fix: 'Tell the user the message as it is; do not retry. app_preview_limitations lists what this preview does not do yet.',
      retryable: false,
    }),
  };
}

/** The registry's up-front refusal of a write on a read-only core document. */
export function readOnlyCoreResult(action: string, why: string): OperationResult {
  return coreFailureResult(action, { ok: false, errorCode: 'READ_ONLY', error: `The project is read-only: ${why}`, details: { why }, retryable: false });
}
