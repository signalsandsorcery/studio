/**
 * S-243 (D-101/D-102): the Export dialog's Name (prefilled from main — the project's last export name,
 * else "<Project> Bounce" — editable, never kept in the viewer-wide saved form) and Tail (Auto / Fixed).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { ArrangementExportDialog } from '../ArrangementExportDialog';
import { DEFAULT_FORM, formProblem, formToParams, loadSavedForm, saveForm, validFormFields } from '../arrangement-export-form';

describe('S-243 form helpers', () => {
  it('sends the trimmed name and a fixed tail; an empty name / an auto tail are left to main', () => {
    expect(formToParams({ ...DEFAULT_FORM, destination: '/x', name: '  fuckyak Bounce ' }, null)).toMatchObject({ name: 'fuckyak Bounce' });
    expect(formToParams({ ...DEFAULT_FORM, destination: '/x', name: '' }, null)).not.toHaveProperty('name');
    expect(formToParams({ ...DEFAULT_FORM, destination: '/x', tailMode: 'fixed', tailSeconds: 1.5 }, null)).toMatchObject({ tail: 1.5 });
    expect(formToParams({ ...DEFAULT_FORM, destination: '/x', tailMode: 'auto' }, null)).not.toHaveProperty('tail');
  });

  it('refuses a fixed tail outside 0–30 s', () => {
    expect(formProblem({ ...DEFAULT_FORM, destination: '/x', tailMode: 'fixed', tailSeconds: 31 })).toMatch(/between 0 and 30/);
    expect(formProblem({ ...DEFAULT_FORM, destination: '/x', tailMode: 'fixed', tailSeconds: 2 })).toBeNull();
  });

  it('the name is per project: never saved in the viewer-wide form; the tail is', () => {
    window.localStorage.clear();
    saveForm({ ...DEFAULT_FORM, destination: '/d', name: 'yapyap Bounce', tailMode: 'fixed', tailSeconds: 2 });
    const saved = loadSavedForm();
    expect(saved).not.toHaveProperty('name');
    expect(saved).toMatchObject({ tailMode: 'fixed', tailSeconds: 2, destination: '/d' });
    expect(validFormFields({ name: 'x', tailMode: 'loop', tailSeconds: 99 })).toEqual({});
  });
});

describe('S-243 Export dialog: Name + Tail', () => {
  let execute: jest.Mock;
  beforeEach(() => {
    window.localStorage.clear();
    execute = jest.fn(async (name: string) => {
      if (name === 'arrangement_export') return { success: true, result: { success: true, changes: { jobId: 'job-1', status: 'running' } } };
      if (name === 'get_job_status') return { success: true, result: { success: true, changes: { status: 'running', progress: 1 } } };
      return { success: false, error: `unexpected ${name}` };
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      tools: { execute },
      arrangement: {
        exportContext: jest.fn(async () => ({ ok: true, data: { defaultFolder: '/Exports', runningJobId: null, defaultName: 'fuckyak Bounce' } })),
        chooseExportFolder: jest.fn(),
      },
      appPaths: { reveal: jest.fn() },
    };
  });

  const exportParams = (): Record<string, unknown> => execute.mock.calls.find((c: unknown[]) => c[0] === 'arrangement_export')?.[1] as Record<string, unknown>;

  it('prefills the Name from main and sends it; an edited name and a fixed tail are sent as typed', async () => {
    render(<ArrangementExportDialog arrangementId="arr-1" arrangementName="Arrangement" staleStems={0} onClose={jest.fn()} />);
    await waitFor(() => expect((screen.getByTestId('export-name') as HTMLInputElement).value).toBe('fuckyak Bounce'));
    fireEvent.change(screen.getByTestId('export-name'), { target: { value: 'fuckyak Club Edit' } });
    fireEvent.change(screen.getByTestId('export-tail-mode'), { target: { value: 'fixed' } });
    fireEvent.change(screen.getByTestId('export-tail-seconds'), { target: { value: '1.5' } });
    fireEvent.click(screen.getByTestId('export-start'));
    await waitFor(() => expect(exportParams()).toBeDefined());
    expect(exportParams()).toMatchObject({ name: 'fuckyak Club Edit', tail: 1.5, path: '/Exports' });
  });

  it('Auto (the default) sends no tail — the tool\'s default', async () => {
    render(<ArrangementExportDialog arrangementId="arr-1" arrangementName="Arrangement" staleStems={0} onClose={jest.fn()} />);
    await waitFor(() => expect((screen.getByTestId('export-name') as HTMLInputElement).value).toBe('fuckyak Bounce'));
    expect((screen.getByTestId('export-tail-mode') as HTMLSelectElement).value).toBe('auto');
    expect(screen.queryByTestId('export-tail-seconds')).toBeNull();
    fireEvent.click(screen.getByTestId('export-start'));
    await waitFor(() => expect(exportParams()).toBeDefined());
    expect(exportParams()).toMatchObject({ name: 'fuckyak Bounce' });
    expect(exportParams()).not.toHaveProperty('tail');
  });
});
