// @vitest-environment jsdom
/**
 * The projects list's empty state (S-202) speaks to the person using the
 * app, not to a developer: what to do on their computer to see a project
 * here — no tool names, no code.
 */
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api', () => ({
  useProjects: () => ({ isLoading: false, error: null, data: { projects: [], folders: [] } }),
  useFolderMutations: () => ({ createFolder: vi.fn(), renameFolder: vi.fn(), moveFolder: vi.fn(), deleteFolder: vi.fn(), moveProject: vi.fn(), isPending: false, error: null }),
  useDeleteProject: () => ({ deleteProject: vi.fn(), isPending: false, error: null }),
}));

import { ProjectsPage } from '../ProjectsPage';

afterEach(cleanup);

describe('ProjectsPage, with no projects', () => {
  it('says how one gets here, in the words of the app', () => {
    const { container } = render(
      <MemoryRouter>
        <ProjectsPage />
      </MemoryRouter>
    );
    const empty = [...container.querySelectorAll('p.status')].map((p) => p.textContent).join(' ');
    expect(empty).toBe('No projects yet. Open a project in Signals & Sorcery on your computer with Cloud sync on, and it appears here.');
    expect(container.querySelector('p.status code')).toBeNull();
  });
});
