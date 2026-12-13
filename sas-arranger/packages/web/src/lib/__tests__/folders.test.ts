import { describe, expect, it } from 'vitest';

import type { ProjectSummary, ProjectsResponse } from '@signalsandsorcery/arranger-contract';

import {
  folderDeleteGuard,
  folderInsertionIndex,
  groupProjects,
  insertionIndex,
} from '../folders';

function project(
  id: string,
  folderId: string | null,
  sortOrder: number,
  updatedAt = '2026-08-06T00:00:00'
): ProjectSummary {
  return {
    project_id: id,
    document_id: `doc-${id}`,
    title: id,
    updated_at: updatedAt,
    latest_bundle: null,
    folder_id: folderId,
    sort_order: sortOrder,
  };
}

describe('groupProjects', () => {
  it('groups by folder, ordering both dimensions', () => {
    const data: ProjectsResponse = {
      projects: [
        project('r2', null, 1),
        project('a1', 'fA', 0),
        project('r1', null, 0),
        project('a2', 'fA', 1),
      ],
      folders: [
        { folder_id: 'fB', name: 'B', sort_order: 1 },
        { folder_id: 'fA', name: 'A', sort_order: 0 },
      ],
    };
    const grouped = groupProjects(data);
    expect(grouped.root.map((p) => p.project_id)).toEqual(['r1', 'r2']);
    expect(grouped.groups.map((g) => g.folder.name)).toEqual(['A', 'B']);
    expect(grouped.groups[0].projects.map((p) => p.project_id)).toEqual(['a1', 'a2']);
    expect(grouped.groups[1].projects).toEqual([]); // empty folders still render
  });

  it('ties on sort_order break newest-first (pre-folder installs)', () => {
    const grouped = groupProjects({
      projects: [
        project('old', null, 0, '2026-01-01T00:00:00'),
        project('new', null, 0, '2026-08-01T00:00:00'),
      ],
      folders: [],
    });
    expect(grouped.root.map((p) => p.project_id)).toEqual(['new', 'old']);
  });

  it('never loses a project pointing at a deleted folder', () => {
    const grouped = groupProjects({
      projects: [project('orphan', 'gone', 0)],
      folders: [],
    });
    expect(grouped.root.map((p) => p.project_id)).toEqual(['orphan']);
  });

  it('tolerates a folder-less legacy payload', () => {
    const grouped = groupProjects({ projects: [project('p', null, 0)] });
    expect(grouped.root).toHaveLength(1);
    expect(grouped.groups).toEqual([]);
  });
});

describe('folderDeleteGuard', () => {
  it('blocks a folder that still holds projects', () => {
    const guard = folderDeleteGuard(3);
    expect(guard.allowed).toBe(false);
    expect(guard.reason).toContain('3 projects');
  });

  it('singularizes the one-project case', () => {
    expect(folderDeleteGuard(1).reason).toContain('1 project —');
  });

  it('allows an empty folder', () => {
    const guard = folderDeleteGuard(0);
    expect(guard.allowed).toBe(true);
    expect(guard.reason).toBeTruthy(); // tooltip either way
  });

  it('agrees with groupProjects about what a folder holds', () => {
    // The count fed to the guard is the same one the UI renders, so an
    // orphaned project (folder deleted underneath it) can't leave a folder
    // looking non-empty.
    const grouped = groupProjects({
      projects: [project('a1', 'fA', 0), project('orphan', 'gone', 0)],
      folders: [
        { folder_id: 'fA', name: 'A', sort_order: 0 },
        { folder_id: 'fB', name: 'B', sort_order: 1 },
      ],
    });
    expect(folderDeleteGuard(grouped.groups[0].projects.length).allowed).toBe(false);
    expect(folderDeleteGuard(grouped.groups[1].projects.length).allowed).toBe(true);
  });
});

describe('insertionIndex', () => {
  const container = [project('a', null, 0), project('b', null, 1), project('c', null, 2)];

  it('drops before a target, excluding the dragged item first', () => {
    // Dragging 'a' onto 'c' within the same container: without 'a' the list
    // is [b, c], so the insert position is 1.
    expect(insertionIndex(container, 'a', 'c')).toBe(1);
  });

  it('drops at the end when no target (folder header / empty space)', () => {
    expect(insertionIndex(container, 'a', null)).toBe(2);
    expect(insertionIndex([], 'x', null)).toBe(0);
  });

  it('falls back to append when the target vanished mid-drag', () => {
    expect(insertionIndex(container, 'a', 'gone')).toBe(2);
  });

  it('mirrors the same convention for folders', () => {
    const folders = [
      { folder_id: 'f1', name: '1', sort_order: 0 },
      { folder_id: 'f2', name: '2', sort_order: 1 },
    ];
    expect(folderInsertionIndex(folders, 'f2', 'f1')).toBe(0);
    expect(folderInsertionIndex(folders, 'f1', null)).toBe(1);
  });
});
