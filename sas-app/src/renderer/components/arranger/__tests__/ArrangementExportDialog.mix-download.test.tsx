/** The Export dialog on Web: one Mix file through the browser's downloads, and no choice that only the desktop app has. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { ArrangementExportDialog } from '../ArrangementExportDialog';

const summary = {
  folder: '', files: [{ kind: 'mix', label: 'Song Bounce.wav', path: 'Song Bounce.wav', bitDepth: 32, sampleRate: 48000, peakDbfs: -3 }], lengthSeconds: 12,
  sampleRate: 48000, master: null, nullTest: null, monoContent: false, abletonBundle: null, metadataPath: null, staleStemsRendered: 0, warnings: [],
};

function open(mixDownload: true | undefined) {
  window.localStorage.clear();
  const start = jest.fn(async (_params: Record<string, unknown>) => ({ success: true, changes: { jobId: 'job-1' } }));
  const execute = jest.fn(async (name: string) => ({ success: true, changes: { status: 'completed', ...(name === 'wait_for_job' ? { result: { changes: summary } } : {}) } }));
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    tools: { execute },
    arrangement: { export: start, exportContext: async () => ({ ok: true, data: { defaultFolder: mixDownload ? '' : '/Exports', runningJobId: null, defaultName: 'Song Bounce', mixDownload } }) },
  };
  render(<ArrangementExportDialog arrangementId="arr-1" arrangementName="Arrangement" staleStems={0} onClose={jest.fn()} />);
  return start;
}
const DESKTOP_ONLY = ['export-master', 'export-master-options', 'export-stems', 'export-ableton', 'export-destination', 'export-choose-folder'];

it('offers the Mix alone, asks for it without a folder, and reports the file', async () => {
  const start = open(true);
  await screen.findByTestId('export-mix-download');
  for (const id of DESKTOP_ONLY) expect(screen.queryByTestId(id)).toBeNull();
  fireEvent.click(screen.getByTestId('export-start'));
  await screen.findByTestId('export-done');
  expect(start.mock.calls[0][0]).toMatchObject({ outputs: ['mix'], name: 'Song Bounce', arrangementId: 'arr-1' });
  expect(start.mock.calls[0][0]).not.toHaveProperty('preset');
  expect(screen.getByTestId('export-files').textContent).toContain('Song Bounce.wav');
  expect(screen.queryByTestId('export-reveal')).toBeNull();
});

it('is as it was on Desktop', async () => {
  const start = open(undefined);
  await waitFor(() => expect(screen.getByTestId<HTMLInputElement>('export-destination').value).toBe('/Exports'));
  for (const id of DESKTOP_ONLY) expect(screen.queryByTestId(id)).not.toBeNull();
  expect(screen.queryByTestId('export-mix-download')).toBeNull();
  fireEvent.click(screen.getByTestId('export-start'));
  expect(await screen.findByTestId('export-reveal')).toBeTruthy();
  expect(start.mock.calls[0][0]).toMatchObject({ outputs: ['mix', 'master'], path: '/Exports', preset: 'streaming' });
});
