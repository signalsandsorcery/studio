/**
 * The arrangement's history (S-199, D-081 "one history"): every device's
 * bursts of edits, newest first — "Mac · 14:02 · 3 edits". Restore makes
 * this device's arrangement that version again as ONE batch of new ops (the
 * contract's replaceDocOps, mute / solo, scene gains, the row order and the
 * take picks included): it syncs like any edit, undoes in one step, and
 * rewrites no one's history.
 */
import type { ArrangementVersion } from '../api';

export interface VersionsPanelProps {
  versions: ArrangementVersion[] | undefined;
  loading: boolean;
  error: string | null;
  /** The synced head (the version you're on, unless edits wait). */
  headDraftId: string | null;
  canRestore: boolean;
  /** The version being restored now. */
  restoring: string | null;
  onRestore: (version: ArrangementVersion) => void;
}

export function VersionsPanel(props: VersionsPanelProps): JSX.Element {
  if (props.error) return <p className="status error">{props.error}</p>;
  if (props.loading && !props.versions) return <p className="status">Loading the history…</p>;
  if (!props.versions || props.versions.length === 0) return <p className="status">No versions yet.</p>;
  return (
    <ol className="versions-list" data-sas-part="versions">
      {props.versions.map((v) => {
        const current = v.draft_id === props.headDraftId;
        return (
          <li key={v.draft_id} data-current={current ? '' : undefined} data-draft-id={v.draft_id}>
            <span className="version-label">{v.label}</span>
            <span className="version-count">
              {v.count} edit{v.count === 1 ? '' : 's'}
            </span>
            {current ? (
              <span className="version-current">current</span>
            ) : (
              <button
                type="button"
                data-sas-part="restore-version"
                disabled={!props.canRestore || props.restoring !== null}
                onClick={() => props.onRestore(v)}
                title="Make the arrangement this version again — one step, undoable; nothing is lost"
              >
                {props.restoring === v.draft_id ? 'Restoring…' : 'Restore this version'}
              </button>
            )}
          </li>
        );
      })}
    </ol>
  );
}
