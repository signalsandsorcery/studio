/** @jest-environment jsdom */
import React from 'react';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { act, render, screen } from '@testing-library/react';
import { PreviewLimitationsSection } from '../PreviewLimitationsSection';
import { previewLimitationsReport, STEM_SEPARATION_NOT_INCLUDED } from '../../../shared/preview/preview-limitations';

const w = window as unknown as { electronAPI?: unknown };
const show = async (execute: (name: string) => Promise<unknown>): Promise<void> => {
  w.electronAPI = { tools: { execute } };
  await act(async () => { render(<PreviewLimitationsSection />); });
};
const about = { version: '1.2.3', licence: 'X' };
const testId = `preview-limitation-${STEM_SEPARATION_NOT_INCLUDED.id}`;

describe('Settings: what only this copy of the app lacks', () => {
  afterEach(() => { delete w.electronAPI; });

  it('a copy without the stem splitter says so', async () => {
    const execute = jest.fn(async (_name: string) => ({ success: true, result: { changes: previewLimitationsReport(about, { stemSplitter: false }, 'darwin') } }));
    await show(execute);
    expect(execute).toHaveBeenCalledWith('app_preview_limitations', {});
    expect(screen.getByTestId(testId).textContent).toContain('cannot split audio into stems');
  });
  it('a copy that has it says nothing about it', async () => {
    await show(async () => ({ success: true, result: { changes: previewLimitationsReport(about, { stemSplitter: true }, 'darwin') } }));
    expect(screen.queryByTestId(testId)).toBeNull();
  });
  it('the fixed list still shows when the tool cannot answer', async () => {
    await show(async () => { throw new Error('no answer'); });
    expect(screen.getByTestId('preview-limitations').querySelectorAll('li').length).toBeGreaterThan(3);
  });
});
