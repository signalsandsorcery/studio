/**
 * S-167: an export is what you hear — the Export dialog names the rows it leaves out (muted /
 * soloed out in the arranger, in Compose, or both), from `arrangement:exportContext`'s
 * silencedRows. Harness: ArrangementExportDialog.test.tsx (a fake `window.electronAPI`).
 */
import { render, screen, waitFor } from '@testing-library/react';
import React from 'react';

import type { ArrangementExportContext } from '../../../../shared/types/arrangement-editor.types';
import { ArrangementExportDialog } from '../ArrangementExportDialog';

let context: ArrangementExportContext;

beforeEach(() => {
  window.localStorage.clear();
  context = { defaultFolder: '/Users/me/Music/Signals & Sorcery Exports', runningJobId: null };
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    tools: { execute: jest.fn(async () => ({ success: false, error: 'not in this test' })) },
    arrangement: { exportContext: jest.fn(async () => ({ ok: true, data: context })), chooseExportFolder: jest.fn() },
    appPaths: { reveal: jest.fn() },
  };
});
afterEach(() => {
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

const renderDialog = (): void => {
  render(<ArrangementExportDialog arrangementId="arr-1" arrangementName="Song" staleStems={0} onClose={jest.fn()} />);
};

describe('S-167: the Export dialog names the rows it leaves out', () => {
  it('the rows the arranger\'s M / S leaves out (S-210: Compose\'s mutes don\'t apply here)', async () => {
    context.silencedRows = [{ name: 'Lead' }, { name: 'Hat' }];
    renderDialog();
    const notice = await screen.findByTestId('export-silenced');
    expect(notice.textContent).toContain('Left out (muted or soloed out here');
    expect(notice.textContent).toContain('Lead, Hat');
    expect(notice.textContent).not.toContain('Compose');
    expect(notice.textContent).toContain('Not in the Mix, and no stems.');
  });

  it('nothing silenced (or an older main without silencedRows): no notice', async () => {
    renderDialog();
    await waitFor(() => expect((window as unknown as { electronAPI: { arrangement: { exportContext: jest.Mock } } }).electronAPI.arrangement.exportContext).toHaveBeenCalled());
    expect(screen.queryByTestId('export-silenced')).toBeNull();
  });
});
