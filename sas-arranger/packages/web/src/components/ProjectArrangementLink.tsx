/**
 * The project's arrangement on its page (D-051: one per project): a direct
 * link to it — its title and where it stands — or nothing before its first
 * desktop sync. Never a list: older desktop lineages (pre-D-051 data) stay
 * reachable by their own links only.
 */
import type { ProjectHead } from '@signalsandsorcery/arranger-contract';
import { Link } from 'react-router-dom';

import { lineageStatus } from '../lib/playback';
import { projectArrangement, projectArrangementPath } from '../lib/projectArrangement';

export function ProjectArrangementLink({ projectId, head }: { projectId: string; head: ProjectHead | null | undefined }): JSX.Element | null {
  const arrangement = projectArrangement(head);
  if (!arrangement) return null;
  return (
    <section className="desktop-arrangements" aria-label="Arrangement">
      <h2>Arrangement</h2>
      <p>
        <Link to={projectArrangementPath(projectId)}>{arrangement.title ?? arrangement.doc_id ?? 'Arrangement'}</Link>
        <span className="status"> · {lineageStatus(arrangement)}</span>
      </p>
    </section>
  );
}
