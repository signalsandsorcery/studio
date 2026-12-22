/** @jest-environment node */
import { describe, expect, it, jest } from '@jest/globals';

const mockIncluded = jest.fn(() => true);
jest.mock('../../services/stem-splitter-installer', () => ({ StemSplitterInstallerService: { isIncluded: () => mockIncluded() } }));

import { app_preview_limitations } from '../preview-release-tools';

const ids = async (): Promise<string[]> => ((await app_preview_limitations.handler({})).changes?.items as Array<{ id: string }>).map((i) => i.id);

describe('app_preview_limitations', () => {
  it('names stem separation only when this copy has no splitter', async () => {
    expect(await ids()).not.toContain('stem-separation-not-included');
    mockIncluded.mockReturnValue(false);
    expect(await ids()).toContain('stem-separation-not-included');
    expect((await app_preview_limitations.handler({})).message).toContain('stem separation');
  });
});
