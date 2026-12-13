/**
 * @jest-environment jsdom
 *
 * S-311 (D-131 "Notes, off by default"): the Export dialog's "Include played notes (MIDI)" — off by
 * default (the request carries no scoreNotes: the tool's default, off); ticked → scoreNotes: true; the
 * choice is remembered like the other options.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import { ArrangementExportDialog } from '../ArrangementExportDialog';
import { DEFAULT_FORM, formToParams, validFormFields } from '../arrangement-export-form';

describe('the form', () => {
  it('off by default; scoreNotes only when ticked; a saved choice survives validation', () => {
    expect(DEFAULT_FORM.scoreNotes).toBe(false);
    expect(formToParams({ ...DEFAULT_FORM, destination: '/x' }, null)).not.toHaveProperty('scoreNotes');
    expect(formToParams({ ...DEFAULT_FORM, destination: '/x', scoreNotes: true }, null)).toMatchObject({ scoreNotes: true });
    expect(validFormFields({ scoreNotes: true })).toEqual({ scoreNotes: true });
    expect(validFormFields({ scoreNotes: 'yes' })).toEqual({});
  });
});

describe('the dialog', () => {
  let execute: jest.Mock;

  beforeEach(() => {
    window.localStorage.clear();
    execute = jest.fn(async (name: string, params: Record<string, unknown>) => {
      if (name === 'arrangement_export') return { success: true, result: { success: true, changes: { jobId: 'job-1', status: 'running' } } };
      if (name === 'get_job_status') return { success: true, result: { success: true, changes: { id: params.jobId, status: 'running', progress: 1 } } };
      if (name === 'wait_for_job') return { success: true, result: { success: true, changes: { status: 'running' } } };
      return { success: false, error: `unexpected ${name}` };
    });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      tools: { execute },
      arrangement: {
        exportContext: jest.fn(async () => ({ ok: true, data: { defaultFolder: '/Exports', runningJobId: null } })),
        chooseExportFolder: jest.fn(async () => ({ ok: true, data: '/Exports' })),
      },
      appPaths: { reveal: jest.fn(async () => ({ ok: true })) },
    };
  });

  const exportCalls = (): unknown[][] => execute.mock.calls.filter((c: unknown[]) => c[0] === 'arrangement_export');

  it('"Include played notes (MIDI)" is unticked by default; ticked, the export asks for the notes', async () => {
    render(<ArrangementExportDialog arrangementId="arr-1" arrangementName="Song" staleStems={0} onClose={jest.fn()} />);
    await waitFor(() => expect((screen.getByTestId('export-destination') as HTMLInputElement).value).toBe('/Exports'));
    const box = screen.getByTestId('export-score-notes') as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(box.closest('label')?.textContent).toContain('Include played notes (MIDI)');
    fireEvent.click(box);
    await act(async () => {
      fireEvent.click(screen.getByTestId('export-start'));
    });
    await waitFor(() => expect(exportCalls()).toHaveLength(1));
    expect(exportCalls()[0][1]).toMatchObject({ scoreNotes: true });
  });
});
