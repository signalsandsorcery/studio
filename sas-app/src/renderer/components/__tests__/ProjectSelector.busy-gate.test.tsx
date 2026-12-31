/**
 * ProjectSelector — one project transition at a time.
 *
 * While an open (row click / from disk) or a create is in flight, EVERY
 * control that could start another transition is disabled: all rows (not
 * just the clicked one), the remove buttons, "Open from Disk…", "+ New
 * Project" and Cancel. Previously only the clicked row was disabled, so a
 * second open could be started mid-load and interleave with the first
 * (2026-08-30). Every settle path (success, structured failure, throw)
 * re-enables the controls.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

const mockUseBinding = jest.fn();

jest.mock('../../contexts/BindingContext', () => ({
  useBinding: () => mockUseBinding()
}));

const mockListProjects = jest.fn();
const mockOpenProject = jest.fn();
const mockRemoveProject = jest.fn();
const mockSaveProjectAs = jest.fn();
const mockNewProject = jest.fn();
const mockOpenProjectFile = jest.fn();

beforeAll(() => {
  (global.window as unknown as Record<string, unknown>).electronAPI = {
    binding: {
      listProjects: mockListProjects,
      openProject: mockOpenProject,
      removeProject: mockRemoveProject,
      saveProjectAs: mockSaveProjectAs,
      newProject: mockNewProject,
      openProjectFile: mockOpenProjectFile
    }
  };
});

import { ProjectSelector } from '../ProjectSelector';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const projects = [
  { id: 'proj-1', name: 'My Song', boundProjectPath: '/p/my-song.sasproj', updatedAt: new Date().toISOString(), fileExists: true },
  { id: 'proj-2', name: 'Old Beat', boundProjectPath: '/p/old-beat.sasproj', updatedAt: new Date().toISOString(), fileExists: true },
];

function rowButton(name: string): HTMLButtonElement {
  const btn = screen.getByText(name).closest('button');
  if (!btn) throw new Error(`no row button for ${name}`);
  return btn as HTMLButtonElement;
}

function removeButtons(): HTMLButtonElement[] {
  return screen.getAllByTitle('Remove from list') as HTMLButtonElement[];
}

function openFromDiskButton(): HTMLButtonElement {
  return screen.getByText(/Open from Disk|Opening…/).closest('button') as HTMLButtonElement;
}

function newProjectButton(): HTMLButtonElement {
  return screen.getByText(/New Project|Creating\.\.\./).closest('button') as HTMLButtonElement;
}

function submitNewProject(name = 'Midnight Acid'): void {
  fireEvent.click(newProjectButton());
  const input = screen.getByTestId('project-selector-new-name-input');
  fireEvent.change(input, { target: { value: name } });
  fireEvent.click(screen.getByTestId('project-selector-create-confirm'));
}

function cancelButton(): HTMLButtonElement {
  return screen.getByText('Cancel').closest('button') as HTMLButtonElement;
}

function root(container: HTMLElement): HTMLElement {
  const el = container.querySelector('.project-selector');
  if (!el) throw new Error('no .project-selector root');
  return el as HTMLElement;
}

function expectAllTransitionControls(container: HTMLElement, disabled: boolean): void {
  expect(rowButton('My Song').disabled).toBe(disabled);
  expect(rowButton('Old Beat').disabled).toBe(disabled);
  for (const btn of removeButtons()) expect(btn.disabled).toBe(disabled);
  expect(openFromDiskButton().disabled).toBe(disabled);
  expect(newProjectButton().disabled).toBe(disabled);
  expect(cancelButton().disabled).toBe(disabled);
  expect(root(container).getAttribute('aria-busy')).toBe(String(disabled));
}

async function renderReady(): Promise<{ container: HTMLElement; onCancel: jest.Mock }> {
  const onCancel = jest.fn();
  const { container } = render(<ProjectSelector mode="bind" onCancel={onCancel} />);
  await waitFor(() => expect(screen.getByText('My Song')).toBeTruthy());
  return { container, onCancel };
}

describe('ProjectSelector — busy gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseBinding.mockReturnValue({
      boundProject: null,
      isLoading: false,
      engineConnected: false,
      refreshState: jest.fn().mockResolvedValue(undefined),
    });
    mockListProjects.mockResolvedValue({ success: true, projects });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['recent', 'disk'])('a project that another program holds (%s): Try again asks for the same one, and is gone when it opens', async (route) => {
    const held = { success: false, error: 'Another program is using it.', mayWorkLater: true, projectId: projects[0].id };
    mockOpenProject.mockResolvedValue(held);
    mockOpenProjectFile.mockResolvedValue(held);
    const switched = jest.fn();
    render(<ProjectSelector mode="bind" onCancel={jest.fn()} onProjectSwitched={switched} />);
    await screen.findByText('My Song');
    fireEvent.click(route === 'disk' ? openFromDiskButton() : rowButton('My Song'));
    const again = await screen.findByRole('button', { name: 'Try again' });
    await waitFor(() => expect((again as HTMLButtonElement).disabled).toBe(false));
    mockOpenProject.mockClear();
    mockOpenProject.mockResolvedValue({ success: true, projectId: projects[0].id });
    fireEvent.click(again);
    await waitFor(() => expect(switched).toHaveBeenCalledWith(projects[0].id));
    expect(mockOpenProject).toHaveBeenCalledWith(projects[0].id);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('any other refusal offers no Try again', async () => {
    mockOpenProject.mockResolvedValue({ success: false, error: 'This project is damaged.' });
    render(<ProjectSelector mode="bind" onCancel={jest.fn()} />);
    await screen.findByText('My Song');
    fireEvent.click(rowButton('My Song'));
    await screen.findByText('This project is damaged.');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it.each(['recent', 'disk', 'new'])('keeps %s failure visible and stays busy while reconciling the binding', async (route) => {
    const read = deferred<void>();
    const refreshState = jest.fn(() => read.promise);
    mockUseBinding.mockReturnValue({ boundProject: null, refreshState });
    const failed = { success: false, error: 'Replacement and restore failed', projectNotFound: true };
    mockOpenProject.mockResolvedValue(failed);
    mockOpenProjectFile.mockResolvedValue(failed);
    mockNewProject.mockResolvedValue(failed);
    const bound = jest.fn();
    const switched = jest.fn();
    const { container } = render(
      <ProjectSelector mode="bind" onCancel={jest.fn()} onProjectBound={bound} onProjectSwitched={switched} />
    );
    await screen.findByText('My Song');
    if (route === 'new') {
      submitNewProject('Fresh Beat');
    } else {
      const control = route === 'disk' ? openFromDiskButton() : rowButton('My Song');
      fireEvent.click(control);
    }
    await waitFor(() => expect(refreshState).toHaveBeenCalledWith({ quiet: true }));
    expect(root(container).getAttribute('aria-busy')).toBe('true');
    await act(async () => { read.reject(new Error('secondary read failure')); });
    await waitFor(() => expect(root(container).getAttribute('aria-busy')).toBe('false'));
    expect(screen.getAllByText(failed.error)).toHaveLength(1);
    expect(screen.queryByText('secondary read failure')).toBeNull();
    if (route === 'recent') expect(mockListProjects).toHaveBeenCalledTimes(2);
    expect(bound).not.toHaveBeenCalled();
    expect(switched).not.toHaveBeenCalled();
  });

  it('cancelling New keeps the prior project without an error or a refresh', async () => {
    mockNewProject.mockResolvedValue({ success: false, cancelled: true, error: 'New project cancelled' });
    const refreshState = jest.fn();
    mockUseBinding.mockReturnValue({ boundProject: null, refreshState });
    const { container } = await renderReady();
    submitNewProject('Cancelled Beat');
    await waitFor(() => expect(mockNewProject).toHaveBeenCalledWith({ name: 'Cancelled Beat' }));
    expectAllTransitionControls(container, false);
    expect(refreshState).not.toHaveBeenCalled();
    expect(screen.queryByText('New project cancelled')).toBeNull();
  });

  it('does not reconcile when the user cancels the unsaved-changes prompt', async () => {
    const refreshState = jest.fn();
    mockUseBinding.mockReturnValue({ boundProject: null, refreshState });
    mockOpenProject.mockResolvedValue({ success: false, cancelled: true });
    const { container } = await renderReady();
    await act(async () => { fireEvent.click(rowButton('My Song')); });
    expectAllTransitionControls(container, false);
    expect(refreshState).not.toHaveBeenCalled();
  });

  it('starts with every control enabled', async () => {
    const { container } = await renderReady();
    expectAllTransitionControls(container, false);
  });

  it('clicking a row disables EVERY row, remove, Open from Disk, New Project and Cancel until the open settles', async () => {
    const gate = deferred<{ success: boolean; error?: string }>();
    mockOpenProject.mockReturnValue(gate.promise);
    const { container, onCancel } = await renderReady();

    fireEvent.click(rowButton('My Song'));

    await waitFor(() => expect(rowButton('Old Beat').disabled).toBe(true));
    expectAllTransitionControls(container, true);
    expect(screen.getByText('Opening...')).toBeTruthy();
    // The row being opened is not dimmed; the others are.
    expect(rowButton('My Song').closest('.project-selector-row')?.classList.contains('disabled')).toBe(false);
    expect(rowButton('Old Beat').closest('.project-selector-row')?.classList.contains('disabled')).toBe(true);

    // A second open cannot be sent — the row is disabled and the IPC was called once.
    fireEvent.click(rowButton('Old Beat'));
    fireEvent.click(cancelButton());
    expect(mockOpenProject).toHaveBeenCalledTimes(1);
    expect(mockOpenProject).toHaveBeenCalledWith('proj-1');
    expect(onCancel).not.toHaveBeenCalled();

    await act(async () => {
      gate.resolve({ success: false, error: 'Project not found' });
      await gate.promise;
    });

    await waitFor(() => expect(screen.getByText('Project not found')).toBeTruthy());
    expectAllTransitionControls(container, false);
  });

  it('re-enables everything when the open throws', async () => {
    const gate = deferred<{ success: boolean }>();
    mockOpenProject.mockReturnValue(gate.promise);
    const { container } = await renderReady();

    fireEvent.click(rowButton('My Song'));
    await waitFor(() => expect(rowButton('Old Beat').disabled).toBe(true));

    await act(async () => {
      gate.reject(new Error('ipc exploded'));
      await gate.promise.catch(() => undefined);
    });

    await waitFor(() => expect(screen.getByText('ipc exploded')).toBeTruthy());
    expectAllTransitionControls(container, false);
  });

  it('surfaces the main-process busy refusal verbatim as the error', async () => {
    mockOpenProject.mockResolvedValue({
      success: false,
      busy: true,
      code: 'PROJECT_TRANSITION_IN_PROGRESS',
      error: 'A project is still opening — wait for it to finish (or fail) before opening or creating another',
    });
    const { container } = await renderReady();

    fireEvent.click(rowButton('My Song'));

    await waitFor(() => expect(screen.getByText(/A project is still opening/)).toBeTruthy());
    expectAllTransitionControls(container, false);
  });

  it('+ New Project disables every row, remove, Open from Disk and Cancel while creating', async () => {
    const gate = deferred<{ success: boolean; error?: string }>();
    mockNewProject.mockReturnValue(gate.promise);
    const { container } = await renderReady();

    submitNewProject('Busy Beat');

    await waitFor(() => expect(rowButton('My Song').disabled).toBe(true));
    expectAllTransitionControls(container, true);
    expect(screen.getByText('Creating...')).toBeTruthy();

    fireEvent.click(rowButton('My Song'));
    expect(mockOpenProject).not.toHaveBeenCalled();

    await act(async () => {
      gate.resolve({ success: false, error: 'Failed to create new project' });
      await gate.promise;
    });

    await waitFor(() => expect(screen.getByText('Failed to create new project')).toBeTruthy());
    expectAllTransitionControls(container, false);
  });

  it('Open from Disk… disables every row, remove, New Project and Cancel while the picker/open is up', async () => {
    const gate = deferred<{ success: boolean; error?: string }>();
    mockOpenProjectFile.mockReturnValue(gate.promise);
    const { container } = await renderReady();

    fireEvent.click(openFromDiskButton());

    await waitFor(() => expect(rowButton('My Song').disabled).toBe(true));
    expectAllTransitionControls(container, true);
    expect(screen.getByText('Opening…')).toBeTruthy();

    fireEvent.click(newProjectButton());
    expect(screen.queryByTestId('project-selector-new-name-input')).toBeNull();
    expect(mockNewProject).not.toHaveBeenCalled();

    await act(async () => {
      // Dismissing the native picker is not an error — controls simply return.
      gate.resolve({ success: false, error: 'Open cancelled' });
      await gate.promise;
    });

    await waitFor(() => expect(rowButton('My Song').disabled).toBe(false));
    expectAllTransitionControls(container, false);
    expect(screen.queryByText('Open cancelled')).toBeNull();
  });
});
