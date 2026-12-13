/**
 * S-372 (D-164): ProjectBindingService.resolveBoundProject, the project renderer-facing IPC answers for in the BIND
 * WINDOW. S-591C step 3: the retired music database's `binding_status = 'bound'` fallback went with the store (the app
 * retires it at startup, D-672, so production never read it): the answer is the in-memory project, read-only.
 */
import { describe, it, expect, beforeEach } from '@jest/globals';
import { ProjectBindingService, type Project } from '../project-binding-service';

const current = (service: ProjectBindingService, project: Partial<Project> | null): void => {
  (service as unknown as { currentProject: Partial<Project> | null }).currentProject = project;
};

describe('ProjectBindingService.resolveBoundProject (S-372)', () => {
  let service: ProjectBindingService;

  beforeEach(() => {
    service = new ProjectBindingService();
  });

  it('no project in memory → null (no legacy store to fall back to)', () => {
    expect(service.getCurrentProject()).toBeNull();
    expect(service.resolveBoundProject()).toBeNull();
  });

  it('the in-memory project, read-only: the binding is the same object afterwards', () => {
    current(service, { id: 'proj-new', name: 'New' });
    expect(service.resolveBoundProject()?.id).toBe('proj-new');
    expect(service.resolveBoundProject()?.id).toBe('proj-new');
    expect(service.getCurrentProject()?.id).toBe('proj-new');
  });

  it('releaseForCoreProject drops the in-memory project', () => {
    current(service, { id: 'proj-old', name: 'Old' });
    service.releaseForCoreProject('core:/m/Beat.sasproject');
    expect(service.getCurrentProject()).toBeNull();
    expect(service.resolveBoundProject()).toBeNull();
  });
});
