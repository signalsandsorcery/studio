/**
 * Projects list with flat folders + manual ordering (drag/drop).
 *
 * DnD is native HTML5 (no library — dependency posture matches the rest of
 * the SPA): drag a project card onto another card to drop BEFORE it, onto a
 * folder header (or its list) to file it there, onto the root strip to pull
 * it back out. Folder headers themselves drag to reorder folders. All math
 * lives in lib/folders.ts (unit-tested); every mutation settles into a
 * ['projects'] refetch — the listing is the single source of truth.
 *
 * Collapse state is per-browser (localStorage), mirroring the desktop app's
 * chevron group-collapse convention.
 *
 * Deletion (both kinds) goes through ConfirmDialog:
 *  - a PROJECT delete purges it from the CLOUD only — the desktop project on
 *    disk is untouched, and `arranger_push` can reconnect it later;
 *  - a FOLDER delete is only offered when the folder is empty (the gateway
 *    refuses a non-empty one with 409 folder_not_empty), so a folder op can
 *    never be mistaken for a way to delete the projects inside it.
 */
import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';

import type { ProjectSummary } from '@signalsandsorcery/arranger-contract';

import { useDeleteProject, useFolderMutations, useProjects } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import {
  folderDeleteGuard,
  folderInsertionIndex,
  groupProjects,
  insertionIndex,
} from '../lib/folders';

type DragPayload =
  | { kind: 'project'; id: string }
  | { kind: 'folder'; id: string };

/** What the confirm modal is currently asking about. */
type PendingDelete =
  | { kind: 'project'; id: string; label: string }
  | { kind: 'folder'; id: string; name: string };

const COLLAPSE_KEY = 'sas.arranger.collapsedFolders';

function loadCollapsed(): Set<string> {
  try {
    const raw = window.localStorage.getItem(COLLAPSE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveCollapsed(collapsed: Set<string>): void {
  try {
    window.localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed]));
  } catch {
    // localStorage unavailable — collapse state just won't persist
  }
}

interface ProjectCardProps {
  project: ProjectSummary;
  dropHinted: boolean;
  onDragStart: (payload: DragPayload) => void;
  onDragEnd: () => void;
  onDragOverCard: (projectId: string) => void;
  onDropOnCard: (projectId: string) => void;
  onRequestDelete: (project: ProjectSummary) => void;
}

function ProjectCard({
  project,
  dropHinted,
  onDragStart,
  onDragEnd,
  onDragOverCard,
  onDropOnCard,
  onRequestDelete,
}: ProjectCardProps): JSX.Element {
  return (
    <li
      draggable
      className={dropHinted ? 'drop-before' : undefined}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        onDragStart({ kind: 'project', id: project.project_id });
      }}
      onDragEnd={onDragEnd}
      onDragOver={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onDragOverCard(project.project_id);
      }}
      onDrop={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onDropOnCard(project.project_id);
      }}
    >
      <Link to={`/p/${project.project_id}`} className="project-card" draggable={false}>
        <span className="project-title">{project.title || project.document_id}</span>
        <span className="project-sub">
          {project.latest_bundle
            ? `pushed ${new Date(project.latest_bundle.sealed_at ?? '').toLocaleString()}`
            : 'never pushed'}
        </span>
      </Link>
      {/* Sibling of the card link, not a child — a button inside an <a> is
          invalid and would navigate on click. */}
      <button
        className="project-delete"
        draggable={false}
        aria-label={`Delete ${project.title || project.document_id} from the cloud`}
        title="Delete from the cloud (your local project is untouched)"
        onClick={() => onRequestDelete(project)}
      >
        ✕
      </button>
    </li>
  );
}

export function ProjectsPage(): JSX.Element {
  const projects = useProjects();
  const mutations = useFolderMutations();
  const [dragging, setDragging] = useState<DragPayload | null>(null);
  const [dropHint, setDropHint] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);
  const [newFolderName, setNewFolderName] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ folderId: string; name: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  // The purge round-trips to object storage, so the modal stays up (showing
  // its in-flight state) until it settles, then closes either way — a failure
  // surfaces in the page's error banner, which the backdrop would have hidden.
  const projectDelete = useDeleteProject(useCallback(() => setPendingDelete(null), []));

  const endDrag = useCallback((): void => {
    setDragging(null);
    setDropHint(null);
  }, []);

  const toggleCollapsed = (folderId: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      saveCollapsed(next);
      return next;
    });
  };

  if (projects.isLoading) return <p className="status">Loading projects…</p>;
  if (projects.error) return <p className="status error">{String(projects.error)}</p>;

  const grouped = groupProjects(projects.data ?? { projects: [] });
  const folders = grouped.groups.map((g) => g.folder);

  /** Drop a dragged project before `beforeId` (null = end) in a container. */
  const dropProject = (
    container: ProjectSummary[],
    folderId: string | null,
    beforeId: string | null
  ): void => {
    if (!dragging || dragging.kind !== 'project') return;
    if (beforeId === dragging.id) return; // dropped on itself — no-op
    mutations.moveProject(
      dragging.id,
      folderId,
      insertionIndex(container, dragging.id, beforeId)
    );
    endDrag();
  };

  /** Drop a dragged folder before `beforeFolderId` (null = end). */
  const dropFolder = (beforeFolderId: string | null): void => {
    if (!dragging || dragging.kind !== 'folder') return;
    if (beforeFolderId === dragging.id) return;
    mutations.moveFolder(
      dragging.id,
      folderInsertionIndex(folders, dragging.id, beforeFolderId)
    );
    endDrag();
  };

  const renderList = (
    list: ProjectSummary[],
    folderId: string | null
  ): JSX.Element => (
    <ul className="project-list">
      {list.map((project) => (
        <ProjectCard
          key={project.project_id}
          project={project}
          dropHinted={dropHint === `proj:${project.project_id}`}
          onDragStart={setDragging}
          onDragEnd={endDrag}
          onDragOverCard={(id) => {
            if (dragging?.kind === 'project' && dragging.id !== id) {
              setDropHint(`proj:${id}`);
            }
          }}
          onDropOnCard={(id) => dropProject(list, folderId, id)}
          onRequestDelete={(target) =>
            setPendingDelete({
              kind: 'project',
              id: target.project_id,
              label: target.title || target.document_id,
            })
          }
        />
      ))}
    </ul>
  );

  /**
   * Run the confirmed delete. A folder delete is a single fast row delete, so
   * the modal closes straight away; a project purge closes from the hook's
   * settle callback instead (see above).
   */
  const confirmDelete = (): void => {
    if (!pendingDelete) return;
    if (pendingDelete.kind === 'project') {
      projectDelete.deleteProject(pendingDelete.id);
      return;
    }
    mutations.deleteFolder(pendingDelete.id);
    setPendingDelete(null);
  };

  const busy = mutations.isPending || projectDelete.isPending;
  const failure = projectDelete.error ?? mutations.error;
  return (
    <div className="page" aria-busy={busy}>
      <div className="projects-header">
        <h1>Projects</h1>
        {newFolderName === null ? (
          <button className="folder-add" onClick={() => setNewFolderName('')}>
            + folder
          </button>
        ) : (
          <input
            className="folder-name-input"
            autoFocus
            value={newFolderName}
            placeholder="folder name"
            maxLength={200}
            onChange={(e) => setNewFolderName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && newFolderName.trim()) {
                mutations.createFolder(newFolderName.trim());
                setNewFolderName(null);
              }
              if (e.key === 'Escape') setNewFolderName(null);
            }}
            onBlur={() => setNewFolderName(null)}
          />
        )}
      </div>
      {failure && <p className="status error">{failure.message}</p>}
      {grouped.root.length === 0 && grouped.groups.length === 0 && (
        <p className="status">No projects yet. Open a project in Signals &amp; Sorcery on your computer with Cloud sync on, and it appears here.</p>
      )}

      <div
        className={`root-zone ${dropHint === 'root' ? 'drop-into' : ''}`}
        onDragOver={(e) => {
          if (dragging?.kind !== 'project') return;
          e.preventDefault();
          setDropHint('root');
        }}
        onDrop={(e) => {
          e.preventDefault();
          dropProject(grouped.root, null, null);
        }}
      >
        {renderList(grouped.root, null)}
        {dragging?.kind === 'project' && (
          <p className="drop-label">drop here for the main list</p>
        )}
      </div>

      {grouped.groups.map(({ folder, projects: contents }) => {
        const isCollapsed = collapsed.has(folder.folder_id);
        const hinted = dropHint === `folder:${folder.folder_id}`;
        const deleteGuard = folderDeleteGuard(contents.length);
        return (
          <section
            key={folder.folder_id}
            className={`folder ${hinted ? 'drop-into' : ''}`}
            onDragOver={(e) => {
              if (dragging?.kind !== 'project') return;
              e.preventDefault();
              setDropHint(`folder:${folder.folder_id}`);
            }}
            onDrop={(e) => {
              e.preventDefault();
              dropProject(contents, folder.folder_id, null);
            }}
          >
            <header
              className="folder-header"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = 'move';
                setDragging({ kind: 'folder', id: folder.folder_id });
              }}
              onDragEnd={endDrag}
              onDragOver={(e) => {
                if (dragging?.kind !== 'folder' || dragging.id === folder.folder_id) return;
                e.preventDefault();
                e.stopPropagation();
                setDropHint(`folder:${folder.folder_id}`);
              }}
              onDrop={(e) => {
                if (dragging?.kind !== 'folder') return;
                e.preventDefault();
                e.stopPropagation();
                dropFolder(folder.folder_id);
              }}
            >
              <button
                className="folder-chevron"
                onClick={() => toggleCollapsed(folder.folder_id)}
                title={isCollapsed ? 'Expand' : 'Collapse'}
              >
                {isCollapsed ? '▸' : '▾'}
              </button>
              {renaming?.folderId === folder.folder_id ? (
                <input
                  className="folder-name-input"
                  autoFocus
                  value={renaming.name}
                  maxLength={200}
                  onChange={(e) => setRenaming({ folderId: folder.folder_id, name: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && renaming.name.trim()) {
                      mutations.renameFolder(folder.folder_id, renaming.name.trim());
                      setRenaming(null);
                    }
                    if (e.key === 'Escape') setRenaming(null);
                  }}
                  onBlur={() => setRenaming(null)}
                />
              ) : (
                <span
                  className="folder-name"
                  onDoubleClick={() =>
                    setRenaming({ folderId: folder.folder_id, name: folder.name })
                  }
                  title="Double-click to rename"
                >
                  {folder.name}
                </span>
              )}
              <span className="folder-count">{contents.length}</span>
              <button
                className="folder-delete"
                title={deleteGuard.reason}
                aria-label={`Delete folder ${folder.name}`}
                disabled={!deleteGuard.allowed}
                onClick={() =>
                  setPendingDelete({
                    kind: 'folder',
                    id: folder.folder_id,
                    name: folder.name,
                  })
                }
              >
                ✕
              </button>
            </header>
            {!isCollapsed && renderList(contents, folder.folder_id)}
            {!isCollapsed && contents.length === 0 && (
              <p className="drop-label">drag projects here</p>
            )}
          </section>
        );
      })}

      {pendingDelete?.kind === 'project' && (
        <ConfirmDialog
          title="Delete from the cloud?"
          confirmLabel="Delete from cloud"
          destructive
          busy={projectDelete.isPending}
          onCancel={() => setPendingDelete(null)}
          onConfirm={confirmDelete}
        >
          <p>
            <strong>{pendingDelete.label}</strong> and everything the cloud holds for
            it — pushed bundles, arrangements, drafts and renders — will be deleted.
            This can&rsquo;t be undone.
          </p>
          <p className="modal-note">
            Your project on this computer is <strong>not</strong> touched. Freeze &amp;
            Push from the desktop app to connect it again.
          </p>
        </ConfirmDialog>
      )}

      {pendingDelete?.kind === 'folder' && (
        <ConfirmDialog
          title="Delete folder?"
          confirmLabel="Delete folder"
          destructive
          busy={mutations.isPending}
          onCancel={() => setPendingDelete(null)}
          onConfirm={confirmDelete}
        >
          <p>
            The empty folder <strong>{pendingDelete.name}</strong> will be removed. No
            projects are affected.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}
