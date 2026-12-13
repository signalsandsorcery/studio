/**
 * S-483 (red team B1): while a core (.sasproject) project is open, resolveBoundProject() never answers a legacy
 * project: the callers (lazily created plugin hosts, decks, scene levels, arrangement IPC) would read and write it under
 * a project the user no longer has open. S-591C step 3: the service is in memory only (no legacy store).
 */
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { ProjectBindingService } from '../project-binding-service';
import { setCurrentCoreProject } from '../../../main/services/core-project-state';

describe('ProjectBindingService.resolveBoundProject with a core project open (S-483 B1)', () => {
  let service: ProjectBindingService;

  beforeEach(() => {
    service = new ProjectBindingService();
    (service as unknown as { currentProject: { id: string; name: string } }).currentProject = { id: 'proj-legacy', name: 'Song A' };
  });

  afterEach(() => {
    setCurrentCoreProject(null);
  });

  it('control: no core project → the in-memory legacy project', () => {
    expect(service.resolveBoundProject()).toMatchObject({ id: 'proj-legacy' });
  });

  it('a core project open → null, never the legacy project', () => {
    setCurrentCoreProject({
      id: 'core:/m/Beat.sasproject',
      path: '/m/Beat.sasproject',
      uuid: 'u-b',
      name: 'Beat',
      tempo: 120,
      mode: 'readWrite',
      readOnly: false,
      readOnlyWhy: null,
      seq: 0,
      committed: { generation: 1, lastSeq: 0 },
      notices: [],
      openedAt: 0,
    });
    expect(service.resolveBoundProject()).toBeNull();
    expect(service.getCurrentProject()).toMatchObject({ id: 'proj-legacy' });
  });
});
