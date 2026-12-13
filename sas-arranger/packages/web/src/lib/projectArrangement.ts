/**
 * One arrangement per project (D-051): a project has ONE desktop arrangement
 * — the lineage its desktop syncs into (a relink adopts new docs into it) —
 * and the web shows it directly, no list. Pre-D-051 data may have left
 * several desktop lineages: the newest head wins, as the gateway's relink
 * picks the newest lineage. Cloud lineages are the project's drafts.
 */
import type { HeadArrangement, ProjectHead } from '@signalsandsorcery/arranger-contract';

/** The project's desktop arrangement, or null when it has none yet. */
export function projectArrangement(head: Pick<ProjectHead, 'arrangements'> | null | undefined): HeadArrangement | null {
  let pick: HeadArrangement | null = null;
  for (const a of head?.arrangements ?? []) {
    if (a.origin !== 'desktop') continue;
    if (!pick || (a.head_created_at ?? '') > (pick.head_created_at ?? '')) pick = a;
  }
  return pick;
}

/** Its stable address: the project's arrangement, whatever its lineage id. */
export function projectArrangementPath(projectId: string): string {
  return `/p/${encodeURIComponent(projectId)}/arrangement`;
}
