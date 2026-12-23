/** @jest-environment node */
import { describe, expect, it, jest } from '@jest/globals';

const mockIncluded = jest.fn(() => true);
jest.mock('../../services/stem-splitter-installer', () => ({ StemSplitterInstallerService: { isIncluded: () => mockIncluded() } }));

import { app_preview_limitations } from '../preview-release-tools';
import { PREVIEW_LIMITATIONS, inAppPreviewLimitations, previewLimitationWords, previewRequirement } from '../../../shared/preview/preview-limitations';

const ids = async (): Promise<string[]> => ((await app_preview_limitations.handler({})).changes?.items as Array<{ id: string }>).map((i) => i.id);

describe('app_preview_limitations', () => {
  it('names stem separation only when this copy has no splitter', async () => {
    expect(await ids()).not.toContain('stem-separation-not-included');
    mockIncluded.mockReturnValue(false);
    expect(await ids()).toContain('stem-separation-not-included');
    expect((await app_preview_limitations.handler({})).message).toContain('stem separation');
  });

  it('names the system it runs on', async () => {
    expect((await app_preview_limitations.handler({})).changes?.platform).toBe(previewRequirement(process.platform));
  });

  it("answers in the app's words now, without decision ids or tool codes", async () => {
    const items = (await app_preview_limitations.handler({})).changes?.items as Array<{ id: string; title: string; text: string }>;
    for (const item of items) {
      expect(item).not.toHaveProperty('decision');
      expect(item).not.toHaveProperty('now');
    }
    for (const item of PREVIEW_LIMITATIONS) expect(items.find((i) => i.id === item.id)).toMatchObject(previewLimitationWords(item));
    expect(items.find((item) => item.id === 'recording')?.text).toContain('Recording works on macOS and Linux');
    expect(items.find((item) => item.id === 'output-routing')?.text).not.toContain('system default');
    for (const item of inAppPreviewLimitations()) expect(previewLimitationWords(item).text).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
  });
});
