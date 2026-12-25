/**
 * @jest-environment jsdom
 *
 * The export writes no score file, so the dialog does not offer one, and a choice that an older version saved is not
 * sent. The hand-off to Ableton Live is offered and sent.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import { ArrangementExportDialog } from '../ArrangementExportDialog';
import { warningText } from '../arrangement-export-form';

it('a warning without a code is a plain sentence; one with a code keeps it', () => {
  expect(warningText('The layer A: was left out.')).toEqual({ code: '', text: 'The layer A: was left out.' });
  expect(warningText('TARGET_MISSED: 2 dB short')).toEqual({ code: 'TARGET_MISSED', text: 'Target missed — 2 dB short' });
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

  it('offers only what is written, also with a choice saved before', async () => {
    window.localStorage.setItem('sas.arrangement-export.form.v1', JSON.stringify({ stems: true, ableton: true, scoreNotes: true }));
    render(<ArrangementExportDialog arrangementId="arr-1" arrangementName="Song" staleStems={0} onClose={jest.fn()} />);
    await waitFor(() => expect((screen.getByTestId('export-destination') as HTMLInputElement).value).toBe('/Exports'));
    expect((screen.getByTestId('export-to-ableton') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByTestId('export-score-notes')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId('export-start'));
    });
    await waitFor(() => expect(exportCalls()).toHaveLength(1));
    expect(exportCalls()[0][1]).toMatchObject({ outputs: ['mix', 'master', 'stems', 'ableton'] });
    expect(exportCalls()[0][1]).not.toHaveProperty('scoreNotes');
  });

  it('where the browser saves the files there is no hand-off to Ableton Live, also with the choice saved before', async () => {
    window.localStorage.setItem('sas.arrangement-export.form.v1', JSON.stringify({ ableton: true }));
    (window.electronAPI.arrangement as unknown as { exportContext: jest.Mock }).exportContext = jest.fn(async () => ({ ok: true, data: { defaultFolder: '', runningJobId: null, download: true } }));
    render(<ArrangementExportDialog arrangementId="arr-1" arrangementName="Song" staleStems={0} onClose={jest.fn()} />);
    await waitFor(() => expect(screen.getByTestId('export-download')).toBeTruthy());
    expect(screen.queryByTestId('export-to-ableton')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId('export-start'));
    });
    await waitFor(() => expect(exportCalls()).toHaveLength(1));
    expect(exportCalls()[0][1]).toMatchObject({ outputs: ['mix', 'master'] });
  });
});
