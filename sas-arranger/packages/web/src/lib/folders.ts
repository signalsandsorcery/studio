/**
 * Pure grouping/ordering math behind the ProjectsPage folder drag/drop —
 * kept out of the component so it is unit-testable (outbox.ts precedent).
 *
 * Ordering contract (mirrors the gateway): projects sort by
 * (sort_order, updated_at DESC) within their container; folders by
 * sort_order. The server's move endpoint takes the position as the index in
 * the target container EXCLUDING the dragged item (it removes-then-inserts),
 * which is exactly what `insertionIndex` computes.
 */
import type {
  FolderSummary,
  ProjectSummary,
  ProjectsResponse,
} from '@signalsandsorcery/arranger-contract';

export interface GroupedProjects {
  /** Projects with no folder, in display order. */
  root: ProjectSummary[];
  /** Every folder (even empty ones), in display order, with its projects. */
  groups: Array<{ folder: FolderSummary; projects: ProjectSummary[] }>;
}

function byManualOrder(a: ProjectSummary, b: ProjectSummary): number {
  const orderA = a.sort_order ?? 0;
  const orderB = b.sort_order ?? 0;
  if (orderA !== orderB) return orderA - orderB;
  return b.updated_at.localeCompare(a.updated_at); // newest first tiebreak
}

export function groupProjects(data: ProjectsResponse): GroupedProjects {
  const folders = [...(data.folders ?? [])].sort((a, b) => a.sort_order - b.sort_order);
  const projects = [...data.projects].sort(byManualOrder);
  const byFolder = new Map<string, ProjectSummary[]>(folders.map((f) => [f.folder_id, []]));
  const root: ProjectSummary[] = [];
  for (const project of projects) {
    const bucket = project.folder_id ? byFolder.get(project.folder_id) : undefined;
    // Unknown folder_id (race with a folder delete) falls back to root —
    // a project must never vanish from the page.
    if (bucket) bucket.push(project);
    else root.push(project);
  }
  return {
    root,
    groups: folders.map((folder) => ({
      folder,
      projects: byFolder.get(folder.folder_id) ?? [],
    })),
  };
}

/**
 * Index to send as `position` when dropping into `container`:
 * before `beforeProjectId`, or at the end when null. The dragged project is
 * excluded first because the server removes it before inserting.
 */
export function insertionIndex(
  container: ProjectSummary[],
  draggedProjectId: string,
  beforeProjectId: string | null
): number {
  const rest = container.filter((p) => p.project_id !== draggedProjectId);
  if (beforeProjectId === null) return rest.length;
  const index = rest.findIndex((p) => p.project_id === beforeProjectId);
  return index === -1 ? rest.length : index;
}

export interface FolderDeleteGuard {
  allowed: boolean;
  /** Tooltip / disabled-reason copy — always present, both ways. */
  reason: string;
}

/**
 * A folder may only be deleted when it is empty — mirrors the gateway's
 * `409 folder_not_empty`. Deleting a full folder used to spill its projects
 * silently back to the root list; refusing instead keeps "delete a folder"
 * from ever looking like a way to delete what's inside it.
 */
export function folderDeleteGuard(projectCount: number): FolderDeleteGuard {
  if (projectCount > 0) {
    return {
      allowed: false,
      reason: `Can't delete a folder holding ${projectCount} project${
        projectCount === 1 ? '' : 's'
      } — drag them out (or delete them) first.`,
    };
  }
  return { allowed: true, reason: 'Delete this empty folder' };
}

/** Same removal-then-insert convention for reordering folders themselves. */
export function folderInsertionIndex(
  folders: FolderSummary[],
  draggedFolderId: string,
  beforeFolderId: string | null
): number {
  const rest = folders.filter((f) => f.folder_id !== draggedFolderId);
  if (beforeFolderId === null) return rest.length;
  const index = rest.findIndex((f) => f.folder_id === beforeFolderId);
  return index === -1 ? rest.length : index;
}
